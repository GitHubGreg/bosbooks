import { useState } from "react";
import { Copy, Check } from "lucide-react";
import { money } from "../../lib/format";
import { timeEntryReviewHref } from "../../../shared/time-entry-review";
import type { TimeReviewEntryRef, TimeReviewReport } from "../../../shared/time-entry-review";

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : label}
    </button>
  );
}

export function TimeEntryLink({ entry }: { entry: TimeReviewEntryRef }) {
  return (
    <a
      href={timeEntryReviewHref(entry.sourceId, entry.date)}
      target="_blank"
      rel="noopener noreferrer"
    >
      {entry.date} · {entry.projectName} · {entry.durationHmm}
      {entry.billed ? " · billed" : ""}
    </a>
  );
}

function EntryMeta({ entry }: { entry: TimeReviewEntryRef }) {
  return (
    <div className="time-review-meta">
      <TimeEntryLink entry={entry} />
      <span className="muted">
        {entry.durationDecimalHours} hr · {entry.openingLine}
      </span>
    </div>
  );
}

function EmptyCategory({ text }: { text: string }) {
  return (
    <p className="muted" style={{ margin: 0 }}>
      {text}
    </p>
  );
}

export function TimeEntryAiReviewReport({ report }: { report: TimeReviewReport }) {
  return (
    <div className="time-review-report">
      <section>
        <h4>1. Wording to correct</h4>
        {report.wording.length === 0 ? (
          <EmptyCategory text="No wording issues found." />
        ) : (
          <ul className="time-review-list">
            {report.wording.map((item) => (
              <li key={`${item.entry.sourceId}-${item.problematicWording}`}>
                <EntryMeta entry={item.entry} />
                <p>
                  Problem: <mark>{item.problematicWording}</mark>
                </p>
                {item.suggestedReplacement ? (
                  <p>
                    Suggested:{" "}
                    <span className="time-review-suggest">{item.suggestedReplacement}</span>
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>2. Potential duplicate billing</h4>
        {report.duplicates.length === 0 ? (
          <EmptyCategory text="No potential duplicate billing found." />
        ) : (
          <ul className="time-review-list">
            {report.duplicates.map((item, i) => (
              <li key={`${item.entries.map((e) => e.sourceId).join("-")}-${i}`}>
                <p>
                  <strong>
                    {item.assessment === "likely" ? "Likely duplication" : "Worth verifying"}
                  </strong>
                </p>
                {item.entries.map((entry) => (
                  <EntryMeta key={entry.sourceId} entry={entry} />
                ))}
                {item.duplicatedContent ? (
                  <p>
                    Shared content: <mark>{item.duplicatedContent}</mark>
                  </p>
                ) : null}
                {item.explanation ? <p>{item.explanation}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>3. Proposed consolidations</h4>
        {report.consolidations.length === 0 ? (
          <EmptyCategory text="No consolidations proposed." />
        ) : (
          <ul className="time-review-list">
            {report.consolidations.map((item) => (
              <li key={`${item.keep.sourceId}-${item.remove.map((e) => e.sourceId).join("-")}`}>
                <p>
                  Keep <TimeEntryLink entry={item.keep} /> ({item.keep.durationDecimalHours} hr):{" "}
                  {item.keep.openingLine}
                </p>
                <p>Delete:</p>
                <ul>
                  {item.remove.map((entry) => (
                    <li key={entry.sourceId}>
                      <TimeEntryLink entry={entry} /> ({entry.durationDecimalHours} hr):{" "}
                      {entry.openingLine}
                    </li>
                  ))}
                </ul>
                <p>
                  Combined time: {item.combinedDecimalHours} hr ({item.combinedHmm}). Time is not
                  reduced.
                </p>
                <div className="time-review-copy">
                  <pre>{item.proposedDescription}</pre>
                  <CopyButton text={item.proposedDescription} label="Copy" />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>4. Other issues</h4>
        {report.other.length === 0 ? (
          <EmptyCategory text="No other issues found." />
        ) : (
          <ul className="time-review-list">
            {report.other.map((item, i) => (
              <li key={`${item.issue}-${i}`}>
                <p>{item.issue}</p>
                {item.entries.map((entry) => (
                  <EntryMeta key={entry.sourceId} entry={entry} />
                ))}
                {item.evidence ? <p className="muted">{item.evidence}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>5. Totals and invoice footer</h4>
        <p>
          {report.totals.entryCount} unbilled {report.totals.entryCount === 1 ? "entry" : "entries"}
          , {report.totals.hmm} ({report.totals.hrMin}).
        </p>
        {report.totals.projects.length > 0 ? (
          <table className="tbl">
            <thead>
              <tr>
                <th>Project</th>
                <th className="num">Entries</th>
                <th className="num">Time</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {report.totals.projects.map((p) => (
                <tr key={p.projectSourceId ?? "none"}>
                  <td>{p.projectName}</td>
                  <td className="num">{p.entryCount}</td>
                  <td className="num">{p.hmm}</td>
                  <td className="num">{money(p.amount, p.currencyCode)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {report.totals.amountsByCurrency.map((row) => (
          <p key={row.currencyCode}>
            Grand total ({row.currencyCode}): {money(row.amount, row.currencyCode)}
          </p>
        ))}
        {report.totals.unratedCount > 0 ? (
          <p className="muted">
            {report.totals.unratedCount}{" "}
            {report.totals.unratedCount === 1 ? "entry has" : "entries have"} no hourly rate and{" "}
            {report.totals.unratedCount === 1 ? "is" : "are"} left out of the amount.
          </p>
        ) : null}
        <div className="time-review-copy">
          <pre>{report.totals.invoiceFooter}</pre>
          <CopyButton text={report.totals.invoiceFooter} label="Copy" />
        </div>
      </section>
    </div>
  );
}
