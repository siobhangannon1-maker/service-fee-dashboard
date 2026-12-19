import { test } from "node:test";
import assert from "node:assert/strict";

import { brisbaneAppointmentDate } from "./appointment-date";

test("a morning appointment stored in UTC gives the Brisbane day", () => {
  // 9:30am Brisbane on 3 Dec is stored as 23:30 UTC on 2 Dec.
  assert.equal(brisbaneAppointmentDate("2026-12-02T23:30:00+00:00"), "2026-12-03");
  assert.equal(brisbaneAppointmentDate("2026-12-02 23:30:00+00"), "2026-12-03");
  assert.equal(brisbaneAppointmentDate("2026-12-02T23:30:00.000Z"), "2026-12-03");
});

test("an afternoon appointment keeps its day", () => {
  assert.equal(brisbaneAppointmentDate("2026-12-03T04:00:00+00:00"), "2026-12-03");
});

test("Praktika local times without a zone are not shifted", () => {
  assert.equal(brisbaneAppointmentDate("2026-12-03 16:32:12"), "2026-12-03");
  assert.equal(brisbaneAppointmentDate("2026-12-03"), "2026-12-03");
});

test("empty or unrecognised values give an empty string", () => {
  assert.equal(brisbaneAppointmentDate(null), "");
  assert.equal(brisbaneAppointmentDate(""), "");
  assert.equal(brisbaneAppointmentDate("03/12/2026"), "");
});
