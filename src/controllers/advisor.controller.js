const prisma = require('../config/prisma');
const { pruneAdvisorStudentLinks } = require('../utils/orphans');
const { getAdvisorRoom } = require('../utils/capacity');

// این فهرست بدون نیاز به ورود در دسترس است، چون دانش‌آموز باید قبل از ثبت‌نام مشاورش را انتخاب کند.
// پارامترهای query:
//   ?instituteId=XXX  — فقط مشاوران همان مؤسسه (اگر ارسال نشود: فقط مشاوران مستقل)
//   ?field=HUMANITIES|MATH_PHYSICS|EXPERIMENTAL  — فقط مشاورانی که این رشته را در تخصص‌هایشان دارند
// برمی‌گرداند: id, fullName, bio, fields (آرایه رشته‌ها), activeStudentCount
async function listActiveAdvisors(req, res, next) {
  try {
    const { instituteId, field } = req.query;

    // اعتبارسنجی field اگر ارسال شده
    let fieldFilter = undefined;
    if (field) {
      if (!['HUMANITIES', 'MATH_PHYSICS', 'EXPERIMENTAL'].includes(field)) {
        return res.status(400).json({ error: 'رشته‌ی تحصیلی نامعتبر است' });
      }
      fieldFilter = field;
    }

    // اعتبارسنجی instituteId اگر ارسال شده
    let targetInstituteId = null;
    let filterByInstitute = false;
    if (instituteId && instituteId !== 'null' && instituteId !== '') {
      const inst = await prisma.institute.findUnique({
        where: { id: instituteId },
        select: { id: true, status: true },
      });
      if (!inst) {
        return res.status(400).json({ error: 'مؤسسه‌ی انتخاب‌شده یافت نشد' });
      }
      if (inst.status !== 'ACTIVE') {
        return res.status(400).json({ error: 'این مؤسسه هنوز تأیید نشده است' });
      }
      targetInstituteId = inst.id;
      filterByInstitute = true;
    }

    // شرط فیلتر:
    //   - با instituteId: فقط مشاوران همون مؤسسه
    //   - بدون instituteId: فقط مشاوران مستقل (instituteId === null)
    //   - با field: فقط مشاورانی که این رشته را در advisorFields دارند
    const where = {
      status: 'ACTIVE',
      ...(fieldFilter
        ? { advisorFields: { some: { field: fieldFilter } } }
        : {}),
      ...(filterByInstitute
        ? { role: 'ADVISOR', instituteId: targetInstituteId }
        : { role: { in: ['ADVISOR', 'SUPERADMIN'] }, instituteId: null }),
    };

    const advisors = await prisma.user.findMany({
      where,
      select: {
        id: true,
        fullName: true,
        photoUrl: true,
        bio: true,
        field: true,
        // رشته‌های تخصص مشاور (چندتا)
        advisorFields: { select: { field: true } },
        // تعداد دانش‌آموزان فعال هر مشاور
        _count: {
          select: {
            asAdvisorLinks: { where: { status: 'ACTIVE' } },
          },
        },
      },
      orderBy: { fullName: 'asc' },
    });

    res.json({
      advisors: advisors.map((a) => ({
        id: a.id,
        fullName: a.fullName,
        photoUrl: a.photoUrl || null,
        bio: a.bio,
        field: a.field, // برای backward compatibility
        fields: a.advisorFields.map((af) => af.field), // آرایه‌ی رشته‌ها
        activeStudentCount: a._count.asAdvisorLinks,
      })),
      filter: {
        type: filterByInstitute ? 'institute' : 'independent',
        instituteId: filterByInstitute ? targetInstituteId : null,
        field: fieldFilter || null,
      },
    });
  } catch (err) {
    next(err);
  }
}

// فهرست عمومی مؤسسه‌های فعال — برای انتخاب در فرم ثبت‌نام
// فقط id و name را برمی‌گرداند (نه کد، نه اطلاعات حساس)
// فقط مؤسسه‌های ACTIVE نمایش داده می‌شوند
async function listPublicInstitutes(req, res, next) {
  try {
    const institutes = await prisma.institute.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        // تعداد مشاوران فعال هر مؤسسه — تا دانش‌آموز بداند گزینه‌های زیادی دارد
        _count: {
          select: {
            members: { where: { role: 'ADVISOR', status: 'ACTIVE' } },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
    res.json({
      institutes: institutes.map((i) => ({
        id: i.id,
        name: i.name,
        activeAdvisorCount: i._count.members,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ====== درخواست‌های اتصال دانش‌آموز به مشاور ======

// مشاور: فهرست دانش‌آموزانی که درخواست اتصال داده‌اند و هنوز PENDING هستند
async function listPendingStudentRequests(req, res, next) {
  try {
    // لینک یتیم (دانش‌آموز حذف‌شده) رابطه‌ی الزامیِ student را null برمی‌گرداند
    // و کل فهرست درخواست‌ها را خراب می‌کند — اول پاکش می‌کنیم.
    await pruneAdvisorStudentLinks();
    const links = await prisma.advisorStudentLink.findMany({
      where: { advisorId: req.user.id, status: 'PENDING' },
      select: {
        id: true,
        createdAt: true,
        student: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            bio: true,
            field: true,
            photoUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ requests: links });
  } catch (err) {
    next(err);
  }
}

// مشاور: فهرست دانش‌آموزان فعال (تأییدشده) — برای کارهای روزمره
async function listActiveStudents(req, res, next) {
  try {
    await pruneAdvisorStudentLinks();
    const links = await prisma.advisorStudentLink.findMany({
      where: { advisorId: req.user.id, status: 'ACTIVE' },
      select: {
        id: true,
        weeklyGoalMinutes: true,
        student: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            bio: true,
            field: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ students: links });
  } catch (err) {
    next(err);
  }
}

// مشاور: قبول یک درخواست اتصال دانش‌آموز
async function acceptStudentRequest(req, res, next) {
  try {
    const { id } = req.params; // id = linkId
    const link = await prisma.advisorStudentLink.findFirst({
      where: { id, advisorId: req.user.id, status: 'PENDING' },
    });
    if (!link) {
      return res.status(404).json({ error: 'درخواست یافت نشد یا قبلاً تصمیم گرفته شده' });
    }
    // سقف دانش‌آموز فعال: مشاور مستقل → سقف شخصی؛ مشاور آموزشگاهی → سقف آموزشگاه
    // اگر ظرفیت پر باشد، دانش‌آموز اضافه می‌شود ولی تا زمان پرداخت ارتقای ظرفیت قفل (capacityLocked) می‌ماند
    const room = await getAdvisorRoom(req.user);
    const locked = !room.ok;
    await prisma.advisorStudentLink.update({
      where: { id },
      data: { status: 'ACTIVE', capacityLocked: locked },
    });
    res.json({
      message: locked
        ? 'دانش‌آموز اضافه شد، ولی به‌دلیل تکمیل ظرفیت تا زمان پرداخت و تأیید ظرفیت مازاد قفل می‌ماند.'
        : 'دانش‌آموز قبول شد. اکنون می‌توانید برای او برنامه و آزمون بسازید.',
      capacityLocked: locked,
    });
  } catch (err) {
    next(err);
  }
}

// مشاور: رد یک درخواست اتصال دانش‌آموز
// وقتی رد می‌شود، link به REJECTED تغییر می‌کند. دانش‌آموز در پنلش می‌بیند که رد شده
// و می‌تواند مشاور دیگری انتخاب کند (با ثبت‌نام مجدد یا endpoint جداگانه).
async function rejectStudentRequest(req, res, next) {
  try {
    const { id } = req.params;
    const link = await prisma.advisorStudentLink.findFirst({
      where: { id, advisorId: req.user.id, status: 'PENDING' },
    });
    if (!link) {
      return res.status(404).json({ error: 'درخواست یافت نشد یا قبلاً تصمیم گرفته شده' });
    }
    await prisma.advisorStudentLink.update({
      where: { id },
      data: { status: 'REJECTED' },
    });
    res.json({ message: 'درخواست دانش‌آموز رد شد' });
  } catch (err) {
    next(err);
  }
}

// مشاور: قطع اتصال یک دانش‌آموز از خودش (حساب و سوابق دانش‌آموز حفظ می‌شود)
async function unlinkStudent(req, res, next) {
  try {
    const { studentId } = req.params;
    const deleted = await prisma.advisorStudentLink.deleteMany({
      where: { advisorId: req.user.id, studentId },
    });
    if (deleted.count === 0) {
      return res.status(404).json({ error: 'اتصال فعالی با این دانش‌آموز یافت نشد' });
    }
    res.json({ message: 'اتصال دانش‌آموز قطع شد و ظرفیت شما آزاد گردید.' });
  } catch (err) {
    next(err);
  }
}

// مشاور: قطع همکاری با آموزشگاه و مستقل شدن
// keepStudentIds: شناسه‌ی دانش‌آموزانی که مشاور مایل است با او بمانند (منتظر تأیید دانش‌آموز: KEEP_PENDING)
async function leaveInstitute(req, res, next) {
  try {
    const advisorId = req.user.id;
    if (!req.user.instituteId) {
      return res.status(400).json({ error: 'شما در حال حاضر عضو هیچ آموزشگاهی نیستید' });
    }
    const keepIds = Array.isArray(req.body?.keepStudentIds)
      ? req.body.keepStudentIds.map(String)
      : [];
    const oldInstituteId = req.user.instituteId;

    const result = await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: advisorId },
        data: { instituteId: null },
      });
      await tx.institute.updateMany({
        where: { id: oldInstituteId, leaderId: advisorId },
        data: { leaderId: null },
      });

      const activeLinks = await tx.advisorStudentLink.findMany({
        where: { advisorId, status: { in: ['ACTIVE', 'PENDING'] } },
        select: { id: true, studentId: true },
      });

      const toKeepIds = activeLinks.filter((l) => keepIds.includes(l.studentId)).map((l) => l.id);
      const toDropIds = activeLinks.filter((l) => !keepIds.includes(l.studentId)).map((l) => l.id);

      if (toKeepIds.length > 0) {
        await tx.advisorStudentLink.updateMany({
          where: { id: { in: toKeepIds } },
          data: { status: 'KEEP_PENDING', capacityLocked: false },
        });
      }
      if (toDropIds.length > 0) {
        await tx.advisorStudentLink.deleteMany({
          where: { id: { in: toDropIds } },
        });
      }
      return { keptPendingCount: toKeepIds.length, unlinkedCount: toDropIds.length };
    });

    const { hasEffectiveAccess } = require('../utils/subscription');
    const needsSubscription = !hasEffectiveAccess(
      { ...req.user, instituteId: null },
      { userSub: req.user.subscription, instituteSub: null }
    );

    res.json({
      message: needsSubscription
        ? 'از آموزشگاه جدا شدید. برای استفاده‌ی مستقل از پلتفرم، اشتراک مشاور مستقل را فعال کنید.'
        : 'از آموزشگاه جدا شدید و به مشاور مستقل تبدیل شدید.',
      ...result,
      needsSubscription,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listActiveAdvisors,
  listPublicInstitutes,
  listPendingStudentRequests,
  listActiveStudents,
  acceptStudentRequest,
  rejectStudentRequest,
  unlinkStudent,
  leaveInstitute,
};
