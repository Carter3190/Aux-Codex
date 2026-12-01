import assert from "node:assert/strict";
import test from "node:test";
import { availabilityForDate, bookingDateBounds, latestBookingStart } from "../src/lib/marketplace/booking-availability.ts";
import { dateAllowed } from "../src/components/ui/field-values.ts";

test("booking calendar applies both request date limits and published weekdays", () => {
  const { minimumDate, maximumDate } = bookingDateBounds(new Date("2026-11-30T23:00:00Z"));
  assert.deepEqual({ minimumDate, maximumDate }, { minimumDate: "2026-12-01", maximumDate: "2027-11-30" });
  const allowed = (date) => dateAllowed(date, minimumDate, maximumDate, [2]);
  assert.equal(allowed("2026-12-01"), true);
  assert.equal(allowed("2026-12-02"), false);
  assert.equal(allowed("2027-11-30"), true);
  assert.equal(allowed("2027-12-07"), false);
});

test("selecting a date uses its own schedule and excludes the closing minute", () => {
  const hours = [{ weekday: 2, startTime: "09:00", endTime: "17:00" }];
  assert.deepEqual(availabilityForDate(hours, "2026-12-01"), hours[0]);
  assert.equal(availabilityForDate(hours, "2026-12-02"), undefined);
  assert.equal(availabilityForDate([], "2026-12-01"), undefined);
  assert.equal(latestBookingStart(hours[0].endTime), "16:59");
  assert.equal(latestBookingStart("24:00"), "23:59");
});
