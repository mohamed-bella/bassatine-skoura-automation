const { Pool } = require("pg");

let pool;

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL not set in .env");
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS reservations (
  id SERIAL PRIMARY KEY,
  message_id TEXT UNIQUE NOT NULL,
  thread_id TEXT,
  booking_id TEXT,
  source TEXT,
  guest_name TEXT,
  checkin_date DATE,
  checkout_date DATE,
  room_type TEXT,
  guests_count INTEGER,
  status TEXT NOT NULL DEFAULT 'confirmed',
  notes TEXT,
  calendar_event_id TEXT,
  last_reply_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS thread_id TEXT;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS last_reply_message_id TEXT;
CREATE INDEX IF NOT EXISTS idx_reservations_booking_id ON reservations (booking_id);
CREATE INDEX IF NOT EXISTS idx_reservations_status ON reservations (status);
CREATE INDEX IF NOT EXISTS idx_reservations_thread_id ON reservations (thread_id);
`;

async function initSchema() {
  await getPool().query(CREATE_TABLE_SQL);
}

async function insertReservation(info, messageId, status, calendarEventId, threadId) {
  const sql = `
    INSERT INTO reservations
      (message_id, thread_id, booking_id, source, guest_name, checkin_date, checkout_date, room_type, guests_count, status, notes, calendar_event_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (message_id) DO UPDATE SET
      status = EXCLUDED.status,
      updated_at = now()
    RETURNING id;
  `;
  const values = [
    messageId,
    threadId || null,
    info.booking_id || null,
    info.source || null,
    info.guest_name || null,
    info.checkin_date || null,
    info.checkout_date || null,
    info.room_type || null,
    info.guests_count || null,
    status,
    info.notes || null,
    calendarEventId || null,
  ];
  const res = await getPool().query(sql, values);
  return res.rows[0].id;
}

async function findActiveByBookingId(bookingId) {
  if (!bookingId) return null;
  const sql = `
    SELECT * FROM reservations
    WHERE booking_id = $1 AND status IN ('confirmed', 'modified')
    ORDER BY updated_at DESC
    LIMIT 1;
  `;
  const res = await getPool().query(sql, [bookingId]);
  return res.rows[0] || null;
}

async function updateReservationDates(id, { checkinDate, checkoutDate, roomType, guestsCount, notes }) {
  const sql = `
    UPDATE reservations
    SET status = 'modified',
        checkin_date = $2,
        checkout_date = $3,
        room_type = COALESCE($4, room_type),
        guests_count = COALESCE($5, guests_count),
        notes = COALESCE($6, notes),
        updated_at = now()
    WHERE id = $1
    RETURNING *;
  `;
  const res = await getPool().query(sql, [id, checkinDate, checkoutDate, roomType || null, guestsCount || null, notes || null]);
  return res.rows[0];
}

async function markCancelledByBookingId(bookingId) {
  const sql = `
    UPDATE reservations
    SET status = 'cancelled', updated_at = now()
    WHERE booking_id = $1 AND status != 'cancelled'
    RETURNING *;
  `;
  const res = await getPool().query(sql, [bookingId]);
  return res.rows;
}

async function getConfirmedReservationsInRange(startDateISO, endDateISO) {
  const sql = `
    SELECT * FROM reservations
    WHERE status IN ('confirmed', 'modified') AND checkin_date >= $1 AND checkin_date < $2
    ORDER BY checkin_date ASC;
  `;
  const res = await getPool().query(sql, [startDateISO, endDateISO]);
  return res.rows;
}

async function getPendingReservations() {
  const res = await getPool().query(
    `SELECT * FROM reservations WHERE status = 'pending' ORDER BY created_at ASC`
  );
  return res.rows;
}

async function confirmPendingById(id, calendarEventId) {
  const sql = `
    UPDATE reservations
    SET status = 'confirmed', calendar_event_id = $2, updated_at = now()
    WHERE id = $1
    RETURNING *;
  `;
  const res = await getPool().query(sql, [id, calendarEventId]);
  return res.rows[0];
}

async function declinePendingById(id) {
  const sql = `
    UPDATE reservations
    SET status = 'declined', updated_at = now()
    WHERE id = $1
    RETURNING *;
  `;
  const res = await getPool().query(sql, [id]);
  return res.rows[0];
}

async function markReplyChecked(id, replyMessageId) {
  await getPool().query(
    `UPDATE reservations SET last_reply_message_id = $2, updated_at = now() WHERE id = $1`,
    [id, replyMessageId]
  );
}

module.exports = {
  getPool,
  initSchema,
  insertReservation,
  findActiveByBookingId,
  updateReservationDates,
  markCancelledByBookingId,
  getPendingReservations,
  confirmPendingById,
  declinePendingById,
  markReplyChecked,
  getConfirmedReservationsInRange,
};
