const prisma = require('../config/prisma');
const { hasEffectiveAccess, CAPACITY_ERROR } = require('./subscription');

// ====== سقف دانش‌آموز فعال ======
// «دانش‌آموز فعال» = حساب ACTIVE + اتصال به مشاور ACTIVE + اشتراک معتبر
// (اشتراک فردی یا اشتراک مؤسسه فعال باشد؛ حساب بدون هیچ رکورد اشتراک مطابق قاعده‌ی
// سازگاری با عقب «فعال» حساب می‌شود).
//
// قاعده‌ی اعمال:
//   - مشاور عضو مؤسسه: فقط سقف مؤسسه (InstituteSubscription.maxStudents) — سقف شخصی ندارد.
//   - مشاور مستقل: سقف شخصی User.maxActiveStudents.
//   - سوپرادمین (در نقش مشاور): بدون سقف.
// سقف فقط «ورودی جدید» را می‌بندد؛ دانش‌آموزان فعلی هیچ‌وقت به‌خاطر کاهش سقف قطع نمی‌شوند.

const ADVISOR_CAPACITY_ERROR = 'ظرفیت دانش‌آموز این مشاور تکمیل است و فعلاً دانش‌آموز جدید نمی‌پذیرد.';
const CAPACITY_LOCKED_ERROR = 'پنل این دانش‌آموز به‌دلیل تکمیل ظرفیت قفل است؛ پس از پرداخت و تأیید ظرفیت مازاد فعال می‌شود.';

const PRICING = {
  INDEPENDENT_ADVISOR_PER_STUDENT: 100000, // ۱۰۰,۰۰۰ تومان به ازای هر دانش‌آموز در ماه
  INSTITUTE_PER_ADVISOR: 150000,           // ۱۵۰,۰۰۰ تومان به ازای هر مشاور مؤسسه در ماه
  INSTITUTE_PER_STUDENT: 50000,            // ۵۰,۰۰۰ تومان به ازای هر دانش‌آموز مؤسسه در ماه
};

function computeAdvisorMonthlyPrice(maxStudents) {
  const n = Number(maxStudents);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n) * PRICING.INDEPENDENT_ADVISOR_PER_STUDENT;
}

function computeInstituteMonthlyPrice(maxAdvisors, maxStudents) {
  const a = Number(maxAdvisors || 0);
  const s = Number(maxStudents || 0);
  if (!Number.isFinite(a) || !Number.isFinite(s) || (a <= 0 && s <= 0)) return null;
  return Math.round(a) * PRICING.INSTITUTE_PER_ADVISOR + Math.round(s) * PRICING.INSTITUTE_PER_STUDENT;
}

const STUDENT_SELECT = {
  id: true,
  role: true,
  status: true,
  subscription: true,
  institute: { select: { subscription: true } },
};

// آیا این دانش‌آموزِ واکشی‌شده (با select بالا) «فعال» حساب می‌شود؟
function isStudentCountable(student) {
  if (!student || student.status !== 'ACTIVE') return false;
  return hasEffectiveAccess(student, {
    userSub: student.subscription,
    instituteSub: student.institute?.subscription || null,
  });
}

// تعداد دانش‌آموزان فعال یک مشاور (فقط لینک‌های غیرقفل)
async function countActiveStudentsOfAdvisor(advisorId, db = prisma) {
  const links = await db.advisorStudentLink.findMany({
    where: { advisorId, status: 'ACTIVE', capacityLocked: false, student: { role: 'STUDENT' } },
    select: { student: { select: STUDENT_SELECT } },
  });
  return links.filter((l) => isStudentCountable(l.student)).length;
}

// تعداد دانش‌آموزان فعال یک مؤسسه (عضو مؤسسه + اتصال ACTIVE غیرقفل به یکی از مشاوران)
async function countActiveStudentsOfInstitute(instituteId, db = prisma) {
  const students = await db.user.findMany({
    where: {
      instituteId,
      role: 'STUDENT',
      status: 'ACTIVE',
      asStudentLinks: { some: { status: 'ACTIVE', capacityLocked: false } },
    },
    select: STUDENT_SELECT,
  });
  return students.filter(isStudentCountable).length;
}

// باز کردن قفل دانش‌آموزانِ در انتظار ظرفیت پس از افزایش سقف مشاور مستقل
async function unlockCapacityLockedStudentsForAdvisor(advisorId, newMax, db = prisma) {
  const lockedLinks = await db.advisorStudentLink.findMany({
    where: { advisorId, status: 'ACTIVE', capacityLocked: true },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (lockedLinks.length === 0) return 0;
  let slots = Infinity;
  if (newMax !== null && newMax !== undefined) {
    const current = await countActiveStudentsOfAdvisor(advisorId, db);
    slots = Math.max(0, newMax - current);
  }
  const toUnlock = lockedLinks.slice(0, slots).map((l) => l.id);
  if (toUnlock.length === 0) return 0;
  await db.advisorStudentLink.updateMany({
    where: { id: { in: toUnlock } },
    data: { capacityLocked: false },
  });
  return toUnlock.length;
}

// باز کردن قفل دانش‌آموزانِ در انتظار ظرفیت پس از افزایش سقف مؤسسه
async function unlockCapacityLockedStudentsForInstitute(instituteId, newMax, db = prisma) {
  const lockedLinks = await db.advisorStudentLink.findMany({
    where: {
      status: 'ACTIVE',
      capacityLocked: true,
      student: { instituteId, role: 'STUDENT' },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (lockedLinks.length === 0) return 0;
  let slots = Infinity;
  if (newMax !== null && newMax !== undefined) {
    const current = await countActiveStudentsOfInstitute(instituteId, db);
    slots = Math.max(0, newMax - current);
  }
  const toUnlock = lockedLinks.slice(0, slots).map((l) => l.id);
  if (toUnlock.length === 0) return 0;
  await db.advisorStudentLink.updateMany({
    where: { id: { in: toUnlock } },
    data: { capacityLocked: false },
  });
  return toUnlock.length;
}

// وضعیت ظرفیت مشاور برای پذیرش دانش‌آموز تازه
//   { scope: 'INSTITUTE'|'ADVISOR'|null, max, count, ok, error }
async function getAdvisorRoom(advisor, db = prisma) {
  if (!advisor) return { scope: null, max: null, count: 0, ok: true };

  if (advisor.instituteId) {
    const sub = await db.instituteSubscription.findUnique({ where: { instituteId: advisor.instituteId } });
    const max = sub?.maxStudents ?? null;
    if (max === null) return { scope: 'INSTITUTE', max: null, count: 0, ok: true };
    const count = await countActiveStudentsOfInstitute(advisor.instituteId, db);
    return { scope: 'INSTITUTE', max, count, ok: count < max, error: CAPACITY_ERROR };
  }

  if (advisor.role === 'SUPERADMIN') return { scope: null, max: null, count: 0, ok: true };

  const max = advisor.maxActiveStudents ?? null;
  if (max === null) return { scope: 'ADVISOR', max: null, count: 0, ok: true };
  const count = await countActiveStudentsOfAdvisor(advisor.id, db);
  return { scope: 'ADVISOR', max, count, ok: count < max, error: ADVISOR_CAPACITY_ERROR };
}

module.exports = {
  ADVISOR_CAPACITY_ERROR,
  CAPACITY_LOCKED_ERROR,
  PRICING,
  computeAdvisorMonthlyPrice,
  computeInstituteMonthlyPrice,
  isStudentCountable,
  countActiveStudentsOfAdvisor,
  countActiveStudentsOfInstitute,
  unlockCapacityLockedStudentsForAdvisor,
  unlockCapacityLockedStudentsForInstitute,
  getAdvisorRoom,
};
