'use strict';
// Server-side notification texts (each recipient gets their own language).
const M = {
  ar: {
    booking_created: 'حجز جديد',
    booking_updated: 'تم تعديل حجز',
    booking_cancelled: 'تم إلغاء حجز',
    attendance_ARRIVED: 'الزائر حضر',
    attendance_NO_SHOW: 'الزائر لم يحضر',
    chalet: 'كوخ',
    by: 'بواسطة',
    test_title: 'إشعار تجريبي',
    test_body: 'الإشعارات تعمل على هذا الجهاز ✓',
  },
  en: {
    booking_created: 'New booking',
    booking_updated: 'Booking updated',
    booking_cancelled: 'Booking cancelled',
    attendance_ARRIVED: 'Guest arrived',
    attendance_NO_SHOW: 'Guest did not show up',
    chalet: 'Chalet',
    by: 'by',
    test_title: 'Test notification',
    test_body: 'Notifications work on this device ✓',
  },
};

function build(kind, lang, booking, actorName) {
  const m = M[lang] || M.ar;
  const title = m[kind] || kind;
  const base = `${booking.guest_name} — ${m.chalet} ${booking.chalet} — ${booking.check_in} → ${booking.check_out}`;
  const body = kind.startsWith('attendance_') ? `${base} (${m.by} ${actorName})` : `${base} (${m.by} ${actorName})`;
  return { title, body };
}

module.exports = { M, build };
