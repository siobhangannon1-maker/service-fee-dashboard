// The calendar date (YYYY-MM-DD) of an appointment in Brisbane.
// appointment_time is stored in UTC, so slicing it gives the previous day
// for appointments before 10am and their clinical notes are not found.
// Values without a time zone (Praktika's own local dates) are used as they are.
export function brisbaneAppointmentDate(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return "";

  const hasZone = /[T\s]\d{2}:\d{2}.*(Z|[+-]\d{2}(:?\d{2})?)$/i.test(text);
  const date = hasZone ? new Date(text) : null;
  if (!date || Number.isNaN(date.getTime())) return text.slice(0, 10);

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Brisbane",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
