import type { PublicAvailability } from "./types";

export function bookingDateBounds(now = new Date()) {
  const offsetDate = (days: number) => {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  return { minimumDate: offsetDate(1), maximumDate: offsetDate(365) };
}

export function availabilityForDate(availability: PublicAvailability[], date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return availability.find((day) => day.weekday === weekday);
}

export function latestBookingStart(endTime: string) {
  const [hours, minutes] = endTime.split(":").map(Number);
  const lastMinute = hours * 60 + minutes - 1;
  return `${String(Math.floor(lastMinute / 60)).padStart(2, "0")}:${String(lastMinute % 60).padStart(2, "0")}`;
}
