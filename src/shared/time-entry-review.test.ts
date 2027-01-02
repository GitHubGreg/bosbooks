import { describe, expect, it } from "vite-plus/test";
import {
  decimalHoursFromSeconds,
  formatHrMin,
  invoiceFooterText,
  mergeAiFindings,
  parseTimeEntryDeepLink,
  sanitizeAiFindings,
  timeEntryReviewHref,
} from "./time-entry-review";

describe("time entry review helpers", () => {
  it("builds a deep link from the entry id and date", () => {
    expect(timeEntryReviewHref("te-1", "2026-11-04")).toBe(
      "/time-tracking?date=2026-11-04&entry=te-1",
    );
  });

  it("reads date and entry from route search, including JSON-quoted values", () => {
    expect(parseTimeEntryDeepLink({ date: "2026-11-04", entry: "te-1" })).toEqual({
      date: "2026-11-04",
      entry: "te-1",
    });
    expect(parseTimeEntryDeepLink({ date: '"2026-11-04"', entry: '"te-1"' })).toEqual({
      date: "2026-11-04",
      entry: "te-1",
    });
    expect(parseTimeEntryDeepLink({ date: "Nov 4", entry: "" })).toEqual({});
  });

  it("adds stored seconds before converting to hours and minutes", () => {
    // 50 minutes + 50 minutes = 1hr40min, not 0.83 + 0.83 hours.
    const seconds = 50 * 60 + 50 * 60;
    expect(formatHrMin(seconds)).toBe("1hr40min");
    expect(decimalHoursFromSeconds(90 * 60)).toBe("1.50");
  });

  it("writes the invoice footer from project seconds", () => {
    expect(
      invoiceFooterText("Jane", 47 * 3600 + 35 * 60, [
        { projectName: "Website", seconds: 19 * 3600 + 50 * 60 },
        { projectName: "Support", seconds: 27 * 3600 + 45 * 60 },
      ]),
    ).toBe(
      [
        "Jane's work (47hr35min) was divided into:",
        "- 19hr50min for Website",
        "- 27hr45min for Support",
      ].join("\n"),
    );
  });

  it("drops AI findings that name unknown entries", () => {
    const clean = sanitizeAiFindings(
      {
        wording: [
          {
            entryId: "te-1",
            problematicWording: "asked the assistant",
            suggestedReplacement: "drafted the reply",
          },
          { entryId: "made-up", problematicWording: "x", suggestedReplacement: "y" },
        ],
        duplicates: [{ entryIds: ["te-1", "ghost"], explanation: "nope" }],
        consolidations: [
          { keepId: "te-1", deleteIds: ["te-2"], proposedDescription: "kept both notes" },
        ],
        other: [{ entryIds: ["te-2"], issue: "check the project" }],
      },
      ["te-1", "te-2"],
    );
    expect(clean.wording).toHaveLength(1);
    expect(clean.duplicates).toHaveLength(0);
    expect(clean.consolidations[0]?.deleteIds).toEqual(["te-2"]);
    expect(clean.other[0]?.entryIds).toEqual(["te-2"]);
  });

  it("merges batch findings without duplicating the same pair", () => {
    const merged = mergeAiFindings([
      {
        wording: [],
        duplicates: [
          {
            entryIds: ["a", "b"],
            duplicatedContent: "same fix",
            explanation: "same work",
            assessment: "likely",
          },
        ],
        consolidations: [],
        other: [],
      },
      {
        wording: [],
        duplicates: [
          {
            entryIds: ["b", "a"],
            duplicatedContent: "same fix",
            explanation: "same work",
            assessment: "verify",
          },
        ],
        consolidations: [],
        other: [],
      },
    ]);
    expect(merged.duplicates).toHaveLength(1);
  });
});
