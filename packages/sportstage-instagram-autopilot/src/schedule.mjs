// Posting-slot arithmetic in a fixed time zone. Pure functions, no I/O.

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Current wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in `timeZone`. */
export function wallClock(now, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

const weekday = date => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

export function validateSlots(slots) {
  if (!Array.isArray(slots) || !slots.length) throw new Error('autopilot.config.json needs at least one slot.');
  for (const slot of slots) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(slot.time ?? '')) throw new Error(`Slot time "${slot.time}" must be HH:MM (24h).`);
    for (const day of slot.days ?? []) if (!WEEKDAYS.includes(day)) throw new Error(`Slot day "${day}" must be one of ${WEEKDAYS.join(', ')}.`);
  }
}

function slotsOn(date, slots) {
  const day = weekday(date);
  return slots.filter(slot => !slot.days?.length || slot.days.includes(day)).map(slot => `${date} ${slot.time}`).sort();
}

/** Most recent slot at or before now, as "YYYY-MM-DD HH:MM" local time, or null if none in the past week. */
export function latestSlot(now, slots, timeZone) {
  const clock = wallClock(now, timeZone);
  const current = `${clock.date} ${clock.time}`;
  for (let back = 0; back <= 7; back += 1) {
    const past = slotsOn(addDays(clock.date, -back), slots).filter(slot => slot <= current);
    if (past.length) return past[past.length - 1];
  }
  return null;
}

/** Next `count` slots strictly after now. */
export function upcomingSlots(now, slots, timeZone, count) {
  const clock = wallClock(now, timeZone);
  const current = `${clock.date} ${clock.time}`;
  const result = [];
  for (let ahead = 0; result.length < count && ahead < 366; ahead += 1) {
    for (const slot of slotsOn(addDays(clock.date, ahead), slots)) if (slot > current && result.length < count) result.push(slot);
  }
  return result;
}

/** Minutes between a local "YYYY-MM-DD HH:MM" slot and now (same time zone). */
export function minutesSince(slot, now, timeZone) {
  const clock = wallClock(now, timeZone);
  const toMinutes = value => {
    const [date, time] = value.split(' ');
    const [hours, minutes] = time.split(':').map(Number);
    return Date.parse(`${date}T00:00:00Z`) / 60000 + hours * 60 + minutes;
  };
  return toMinutes(`${clock.date} ${clock.time}`) - toMinutes(slot);
}

/**
 * Decide whether this run should publish: a new slot has opened since the last
 * published slot and it is still within the grace window (so a long outage
 * doesn't dump a backlog all at once).
 */
export function dueSlot({ now, slots, timeZone, lastSlot, graceHours = 6 }) {
  const slot = latestSlot(now, slots, timeZone);
  if (!slot || slot === lastSlot) return null;
  if (lastSlot && slot < lastSlot) return null;
  return minutesSince(slot, now, timeZone) <= graceHours * 60 ? slot : null;
}
