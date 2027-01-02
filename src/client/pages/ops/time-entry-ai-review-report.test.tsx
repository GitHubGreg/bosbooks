import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { TimeEntryAiReviewReport } from "./time-entry-ai-review-report";
import type { TimeReviewReport } from "../../../shared/time-entry-review";

const entry = {
  sourceId: "te-1",
  date: "2026-11-04",
  projectName: "Website",
  durationSeconds: 3600,
  durationHmm: "1:00",
  durationDecimalHours: "1.00",
  openingLine: "Fixed the login bug",
  billed: false,
};

const report: TimeReviewReport = {
  complete: true,
  clientSourceId: "c-acme",
  clientName: "Acme Inc.",
  wording: [
    {
      entry,
      problematicWording: "asked the assistant to draft the reply",
      suggestedReplacement: "Drafted the client reply",
    },
  ],
  duplicates: [
    {
      entries: [entry, { ...entry, sourceId: "te-2", openingLine: "Fixed the login bug again" }],
      duplicatedContent: "Fixed the login bug",
      explanation: "Both entries describe the same fix.",
      assessment: "likely",
    },
  ],
  consolidations: [
    {
      keep: entry,
      remove: [{ ...entry, sourceId: "te-2", openingLine: "Fixed the login bug again" }],
      combinedSeconds: 7200,
      combinedHmm: "2:00",
      combinedDecimalHours: "2.00",
      proposedDescription: "Fixed the login bug\nFixed the login bug again",
    },
  ],
  other: [],
  totals: {
    entryCount: 2,
    seconds: 7200,
    hmm: "2:00",
    hrMin: "2hr00min",
    projects: [
      {
        projectSourceId: "p-web",
        projectName: "Website",
        entryCount: 2,
        seconds: 7200,
        hmm: "2:00",
        amount: 200,
        currencyCode: "USD",
      },
    ],
    amountsByCurrency: [{ currencyCode: "USD", amount: 200 }],
    invoiceFooter: "Jane's work (2hr00min) was divided into:\n- 2hr00min for Website",
    unratedCount: 0,
    invoicePreviewTotal: 200,
    invoicePreviewCurrency: "USD",
  },
};

describe("TimeEntryAiReviewReport", () => {
  it("renders every section, entry links and copyable text", () => {
    const html = renderToStaticMarkup(<TimeEntryAiReviewReport report={report} />);
    expect(html).toContain("1. Wording to correct");
    expect(html).toContain("2. Potential duplicate billing");
    expect(html).toContain("3. Proposed consolidations");
    expect(html).toContain("4. Other issues");
    expect(html).toContain("No other issues found.");
    expect(html).toContain("5. Totals and invoice footer");
    expect(html).toContain('href="/time-tracking?date=2026-11-04&amp;entry=te-1"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain("asked the assistant to draft the reply");
    expect(html).toContain("Drafted the client reply");
    expect(html).toContain("Jane&#x27;s work (2hr00min) was divided into:");
    expect(html).toContain("Copy");
  });

  it("says when a category is empty", () => {
    const html = renderToStaticMarkup(
      <TimeEntryAiReviewReport
        report={{ ...report, wording: [], duplicates: [], consolidations: [] }}
      />,
    );
    expect(html).toContain("No wording issues found.");
    expect(html).toContain("No potential duplicate billing found.");
    expect(html).toContain("No consolidations proposed.");
  });
});
