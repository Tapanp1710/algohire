import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, pdfUrl } from '../api';
import { Alert, Button, Card, Field, Icon, Loading, PageHeader, StatusBadge, fmtDateTime } from '../components/ui';

const ID_RE = /^AH-\d{4}-[0-9A-Z]{8}$/;
const VERDICT: Record<string, { tone: string; icon: string; title: string; text: string }> = {
  valid: { tone: 'success', icon: 'checkCircle', title: 'Valid certificate', text: 'This certificate was issued by AlgoHire and is currently valid.' },
  revoked: { tone: 'danger', icon: 'xCircle', title: 'Revoked — not valid', text: 'This certificate has been revoked and must not be accepted.' },
  replaced: { tone: 'warning', icon: 'replace', title: 'Replaced — not valid', text: 'This certificate was superseded by a corrected certificate. Check the replacement instead.' },
  not_found: { tone: 'neutral', icon: 'search', title: 'No matching certificate', text: 'No certificate with this ID exists. Check the ID for typing errors.' },
  invalid_format: { tone: 'neutral', icon: 'alert', title: 'Not a valid certificate ID', text: 'Certificate IDs look like AH-2026-7Q3KX9ZB.' },
};

export default function VerifyPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [input, setInput] = useState(id ?? '');
  const [result, setResult] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [inputErr, setInputErr] = useState('');

  useEffect(() => {
    setResult(null); setError('');
    if (!id) return;
    setInput(id); setLoading(true);
    api('verification', `/verify/${encodeURIComponent(id)}`)
      .then(setResult)
      .catch((e: ApiError) => (e.body?.status ? setResult(e.body) : setError(e.status === 0 || e.status >= 500 ? 'The verification service could not be reached. Try again shortly.' : e.message)))
      .finally(() => setLoading(false));
  }, [id]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const v = input.trim().toUpperCase();
    if (!v) { setInputErr('Enter a certificate ID.'); return; }
    if (!ID_RE.test(v)) { setInputErr('Certificate IDs have the form AH-2026-XXXXXXXX (8 letters or digits).'); return; }
    setInputErr(''); nav(`/verify/${v}`);
  };
  const v = result ? VERDICT[result.status] ?? VERDICT.not_found : null;
  const hasCert = result && !['not_found', 'invalid_format'].includes(result.status);

  return (
    <div style={{ maxWidth: 920, margin: '0 auto' }}>
      <PageHeader title="Verify a certificate" description="Anyone can check a certificate — no account needed. Scan the QR code printed on the certificate, or enter its ID." />
      <Card>
        <form onSubmit={submit} noValidate>
          <Field label="Certificate ID" htmlFor="cert-id" error={inputErr} hint="Printed at the bottom-left of the certificate. The QR code at the bottom-right opens this page directly.">
            <div className="row" style={{ flexWrap: 'nowrap' }}>
              <input id="cert-id" className={`input mono${inputErr ? ' invalid' : ''}`} style={{ height: 40, fontSize: 15, letterSpacing: '.04em' }}
                placeholder="AH-2026-XXXXXXXX" value={input} autoComplete="off" spellCheck={false} onChange={(e) => setInput(e.target.value)} />
              <Button variant="primary" type="submit" icon="shield" style={{ height: 40 }} loading={loading}>Verify</Button>
            </div>
          </Field>
        </form>
      </Card>

      {loading && <Loading label="Checking certificate…" />}
      {error && <Alert tone="danger" title="Verification unavailable">{error}</Alert>}

      {result && v && !loading && (
        <section className="card" aria-live="polite">
          <div className={`verdict tone-${v.tone}`} style={{ borderLeft: 0, borderRight: 0, borderTop: 0 }}>
            <div className="vi"><Icon name={v.icon} size={24} /></div>
            <div><div className="vt">{v.title}</div><div className="vd">{v.text}</div></div>
          </div>
          <div className="card-body">
            <div className="kv">
              <div className="k">Certificate ID</div><div><span className="mono strong">{result.certificateId}</span> <StatusBadge status={result.status} /></div>
              {result.candidateName && <><div className="k">Awarded to</div><div className="strong">{result.candidateName}</div></>}
              {result.courseName && <><div className="k">Course</div><div>{result.courseName}</div></>}
              {result.centreName && <><div className="k">Training centre</div><div>{result.centreName}</div></>}
              {result.issuedAt && <><div className="k">Issued</div><div>{fmtDateTime(result.issuedAt)}</div></>}
              {result.revokedReason && <><div className="k">Revocation</div><div className="t-danger">{result.revokedReason}{result.revokedAt ? ` · ${fmtDateTime(result.revokedAt)}` : ''}</div></>}
              {result.replacedBy && <><div className="k">Replaced by</div><div><Link className="mono strong" to={`/verify/${result.replacedBy}`}>{result.replacedBy}</Link> <span className="muted small">— verify the replacement</span></div></>}
              {result.replaces && <><div className="k">Replaces</div><div><Link className="mono" to={`/verify/${result.replaces}`}>{result.replaces}</Link> <span className="muted small">(earlier certificate, no longer valid)</span></div></>}
              {result.pdfSha256 && <><div className="k">Document fingerprint</div><div className="mono small" title={result.pdfSha256} style={{ wordBreak: 'break-all' }}>SHA-256 {result.pdfSha256}</div></>}
            </div>
          </div>
          {hasCert && (
            <div className="card-foot" style={{ justifyContent: 'flex-start' }}>
              <a className="btn btn-primary" href={pdfUrl(result.certificateId)} download={`${result.certificateId}.pdf`}><Icon name="download" size={15} />Download PDF</a>
              <a className="btn btn-secondary" href={pdfUrl(result.certificateId)} target="_blank" rel="noreferrer"><Icon name="external" size={15} />Open in new tab</a>
              <span className="small muted" style={{ marginLeft: 'auto' }}>Checked against the verification service ({result.source === 'cache' ? 'cached' : 'live'} record)</span>
            </div>
          )}
        </section>
      )}

      {hasCert && !loading && (
        <Card title="Certificate document" sub={<><Icon name="qr" size={13} /> The QR code is printed at the bottom-right of the certificate — scanning it opens this page for the certificate.</>}>
          <object className="pdf-frame" data={`${pdfUrl(result.certificateId)}#view=FitH`} type="application/pdf" aria-label={`Certificate ${result.certificateId}`}>
            <EmptyPreview id={result.certificateId} />
          </object>
        </Card>
      )}

      {result?.status === 'valid' && !loading && <CorrectionCard certificateId={result.certificateId} />}
    </div>
  );
}

function EmptyPreview({ id }: { id: string }) {
  return <div style={{ padding: 24 }} className="muted">Your browser cannot display PDFs inline. <a href={pdfUrl(id)} target="_blank" rel="noreferrer">Open the certificate</a>.</div>;
}

function CorrectionCard({ certificateId }: { certificateId: string }) {
  const [form, setForm] = useState({ phone: '', name: '', reason: '' });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState('');
  const errors = {
    phone: /^(\+91)?[6-9]\d{9}$/.test(form.phone.replace(/[\s-]/g, '')) ? '' : 'Enter the 10-digit mobile number registered with your training centre.',
    name: form.name.trim().length >= 2 && form.name.trim().length <= 100 ? '' : 'Enter your full name as it should appear (2–100 characters).',
    reason: form.reason.trim().length >= 5 ? '' : 'Briefly explain what is wrong (at least 5 characters).',
  };
  const valid = !errors.phone && !errors.name && !errors.reason;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setTouched(true); setErr('');
    if (!valid) return;
    setBusy(true);
    try { await api('workflow', '/corrections', { body: { certificateId, phone: form.phone, changes: { name: form.name.trim() }, reason: form.reason.trim() } }); setDone(true); }
    catch (e2) { setErr((e2 as Error).message === 'phone number does not match certificate holder' ? 'That mobile number does not match our records for this certificate.' : (e2 as Error).message); }
    finally { setBusy(false); }
  };
  if (done) return <Alert tone="success" title="Correction request submitted">An administrator will review it. If approved, a corrected certificate is issued and this one is marked as replaced.</Alert>;
  return (
    <Card title="Request a name correction" sub="For the certificate holder. Every request is reviewed by an administrator; approved corrections issue a new certificate.">
      <form onSubmit={submit} noValidate>
        {err && <Alert tone="danger">{err}</Alert>}
        <div className="form-grid">
          <Field label="Registered mobile number" htmlFor="c-phone" error={touched && errors.phone}>
            <input id="c-phone" className={`input${touched && errors.phone ? ' invalid' : ''}`} inputMode="tel" placeholder="98765 43210" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </Field>
          <Field label="Corrected full name" htmlFor="c-name" error={touched && errors.name}>
            <input id="c-name" className={`input${touched && errors.name ? ' invalid' : ''}`} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
        </div>
        <div className="mt-12">
          <Field label="Reason" htmlFor="c-reason" error={touched && errors.reason}>
            <textarea id="c-reason" className={`textarea${touched && errors.reason ? ' invalid' : ''}`} rows={2} placeholder="e.g. Middle initial missing" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </Field>
        </div>
        <div className="row mt-16" style={{ justifyContent: 'flex-end' }}><Button variant="primary" type="submit" loading={busy}>Submit request</Button></div>
      </form>
    </Card>
  );
}
