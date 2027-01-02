import { useState } from "react";
import { Modal } from "../../components/form-bits";
import { ClientPicker } from "../../components/client-picker";
import { Loading } from "../../components/ui";
import { apiSend, errorMessage } from "../../lib/api";
import type { TimeReviewReport } from "../../../shared/time-entry-review";
import { TimeEntryAiReviewReport } from "./time-entry-ai-review-report";

export function TimeEntryAiReviewModal({ onClose }: { onClose: () => void }) {
  const [clientId, setClientId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<TimeReviewReport | null>(null);

  const analyze = async () => {
    if (!clientId) {
      setError("Choose a client first.");
      return;
    }
    setPending(true);
    setError(null);
    setReport(null);
    try {
      const result = await apiSend<TimeReviewReport>("/api/time-entries/ai-review", "POST", {
        clientSourceId: clientId,
      });
      if (!result.complete) {
        setError("The review did not finish. Nothing is shown as a complete report.");
        return;
      }
      setReport(result);
    } catch (err) {
      setError(errorMessage(err, "The review could not be completed."));
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      title="AI check"
      className="modal time-review-modal"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void analyze()}
            disabled={pending || !clientId}
          >
            {report ? "Rerun analysis" : "Analyze unbilled time"}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="time-review-client">Client</label>
        <ClientPicker
          id="time-review-client"
          value={clientId}
          onChange={(id) => {
            setClientId(id);
            setReport(null);
            setError(null);
          }}
        />
      </div>
      {pending ? <Loading /> : null}
      {error ? (
        <p className="muted" role="alert">
          {error}
        </p>
      ) : null}
      {!pending && !error && !report ? (
        <p className="muted" style={{ margin: 0 }}>
          Choose a client, then analyze their unbilled time. This does not change any entries.
        </p>
      ) : null}
      {!pending && report ? <TimeEntryAiReviewReport report={report} /> : null}
    </Modal>
  );
}
