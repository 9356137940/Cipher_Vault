import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import { AiBadge } from '../components/StatusBadge';
import EmptyState from '../components/EmptyState';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';
import { SkeletonText } from '../components/Skeleton';

function readStaged() {
  try {
    return JSON.parse(sessionStorage.getItem('cv_redeemed') || 'null');
  } catch {
    return null;
  }
}

function sourceLine(source) {
  const parts = [];
  if (source.pageNumber) parts.push(`Page ${source.pageNumber}`);
  if (source.section) parts.push(source.section);
  if (!parts.length && source.sourceKind === 'text') parts.push('Full document');
  return parts.join(' · ');
}

/**
 * Source references come from the metadata stored with each retrieved chunk.
 * The project has no page-level document viewer, so they are displayed as
 * non-clickable references rather than inventing an unsafe preview path.
 */
function SourcesBlock({ sources, compact }) {
  if (!sources || sources.length === 0) {
    return <p className="hint" style={{ marginTop: '0.6rem' }}>No document sources were used for this answer.</p>;
  }
  return (
    <div className="sources">
      <div className="sources-title">Sources</div>
      <div className="source-list">
        {sources.map((source, i) => (
          <div className="source-row" key={`${source.fileName}-${source.pageNumber}-${source.chunkId}-${i}`}>
            <span className="source-file" aria-hidden="true">
              <Icon name="file" size={12} />
            </span>
            <span style={{ minWidth: 0 }}>
              <span className="source-name">{source.fileName || 'Authorized document'}</span>
              {sourceLine(source) ? (
                <span className={`source-page${compact ? '' : ''}`}> — {sourceLine(source)}</span>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function WorkspacePage() {
  const { token } = useAuth();
  const [params] = useSearchParams();
  const requestedId = params.get('package');
  const [staged, setStaged] = useState(readStaged);
  const [aiStatus, setAiStatus] = useState('NOT_INDEXED');
  const [indexed, setIndexed] = useState(false);
  const [indexedWith, setIndexedWith] = useState(null);
  const [summary, setSummary] = useState('');
  const [summarySources, setSummarySources] = useState([]);
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState('');

  // The document must have been opened on this device first: the content only
  // exists in memory after an authorized delivery.
  useEffect(() => {
    setStaged(readStaged());
  }, [requestedId]);

  const selected = useMemo(() => {
    if (!staged) return null;
    if (requestedId && String(staged.packageId) !== String(requestedId)) return null;
    return staged;
  }, [staged, requestedId]);

  useEffect(() => {
    if (!selected) return;
    api
      .receivedDocuments(token)
      .then((res) => {
        const match = (res.data.documents || []).find((d) => String(d.id) === String(selected.packageId));
        setAiStatus(match?.aiStatus || 'NOT_INDEXED');
      })
      .catch(() => setAiStatus('NOT_INDEXED'));
  }, [selected, token]);

  if (!selected) {
    return (
      <div>
        <PageHeader
          eyebrow="Local document intelligence"
          title="AI workspace"
          subtitle="Local pipeline only: extract → embed → ChromaDB → Qwen2.5 3B via Ollama. No cloud AI."
        />
        <div className="panel">
          <EmptyState
            icon="spark"
            title="No AI-ready documents."
            action={
              <>
                <Link to="/app/received" className="btn">
                  <Icon name="inbox" />
                  Received documents
                </Link>
                <Link to="/app/scan" className="btn secondary">
                  <Icon name="qr" />
                  QR scanner
                </Link>
              </>
            }
          >
            Open a document from Received documents or the QR scanner first. Content is only staged in memory after a
            successful authorized delivery.
          </EmptyState>
        </div>
      </div>
    );
  }

  async function indexDoc() {
    setLoading('index');
    setError('');
    setAiStatus('indexing');
    try {
      const res = await api.aiIndex(token, {
        packageId: selected.packageId,
        filename: selected.originalName,
        mimeType: selected.mimeType,
        contentBase64: selected.contentBase64,
      });
      setIndexedWith(res.data.indexedWith || null);
      setIndexed(true);
      setAiStatus('ready');
    } catch (err) {
      setIndexedWith(null);
      setAiStatus('failed');
      setError(`${err.errorCode || 'AI_INDEXING_FAILED'}: ${err.message}`);
    } finally {
      setLoading('');
    }
  }

  /**
   * How the document was actually read. A scanned PDF or a photo has no text
   * layer, so saying "extracted" without this would overstate what happened.
   */
  const readMethod = (() => {
    if (!indexedWith) return null;
    const label = {
      pdf_text: 'PDF text layer',
      pdf_scanned: 'PDF scan, read with OCR',
      pdf_mixed: 'PDF with mixed text and scanned pages',
      image: 'image, read with OCR',
      text: 'plain text',
    }[indexedWith.documentType];
    if (!label) return null;
    const confidence = indexedWith.ocrConfidence;
    const detail =
      indexedWith.usedOcr && typeof confidence === 'number'
        ? ` · OCR confidence ${Math.round(confidence * 100)}%`
        : '';
    const pages = indexedWith.pageCount ? ` · ${indexedWith.pageCount} page${indexedWith.pageCount === 1 ? '' : 's'}` : '';
    return `${label}${detail}${pages}`;
  })();

  async function loadSummary() {
    setLoading('summary');
    setError('');
    try {
      const res = await api.aiSummary(token, selected.packageId);
      setSummary(res.data.summary);
      setSummarySources(res.data.sources || []);
    } catch (err) {
      setError(`${err.errorCode || 'AI_SERVICE_UNAVAILABLE'}: ${err.message}`);
    } finally {
      setLoading('');
    }
  }

  async function ask() {
    setLoading('chat');
    setError('');
    try {
      const res = await api.aiChat(token, { packageId: selected.packageId, question });
      setMessages((m) => [
        ...m,
        { q: question, a: res.data.answer, sources: res.data.sources || [] },
      ]);
      setQuestion('');
    } catch (err) {
      setError(`${err.errorCode || 'AI_SERVICE_UNAVAILABLE'}: ${err.message}`);
    } finally {
      setLoading('');
    }
  }

  const ready = aiStatus === 'ready' || indexed;
  const lastSources = messages.length ? messages[messages.length - 1].sources : [];

  return (
    <div>
      <PageHeader
        eyebrow="Local document intelligence"
        title="AI workspace"
        subtitle="Local pipeline only: extract → embed → ChromaDB → Qwen2.5 3B via Ollama. No cloud AI."
        meta={
          <>
            <AiBadge status={aiStatus} />
            <span className={`ai-local${ready ? '' : ' is-offline'}`}>
              <span className="dot" aria-hidden="true" />
              {ready ? 'Local AI active' : 'Local AI idle'}
            </span>
            <span className="badge badge-muted">Local processing only</span>
          </>
        }
      />

      {error ? <ErrorState raw={error} /> : null}

      <div className="ai-layout">
        {/* Left: the document that is open on this device. */}
        <div className="ai-column">
          <section className="ai-card">
            <div className="sources-title">Document</div>
            <div className="ai-file">
              <span className="ai-file-icon" aria-hidden="true">
                <Icon name="file" />
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="ai-file-name">{selected.originalName}</div>
                <div className="muted small">
                  {selected.mimeType} · package {String(selected.packageId)}
                </div>
              </div>
            </div>

            <div className="stack" style={{ marginTop: '0.9rem' }}>
              <button
                type="button"
                className="block"
                disabled={loading === 'index'}
                onClick={indexDoc}
              >
                {loading === 'index' ? 'Indexing locally…' : indexed ? 'Re-index locally' : 'Index with local AI'}
              </button>
              <button
                type="button"
                className="secondary block"
                disabled={!ready || loading === 'summary'}
                onClick={loadSummary}
                title={ready ? 'Summarize with the local model' : 'Index the document first'}
              >
                {loading === 'summary' ? 'Summarizing…' : 'Generate summary'}
              </button>
            </div>
            {readMethod ? (
              <p className="hint" style={{ marginTop: '0.75rem' }}>
                Read via {readMethod}. Answers come only from this content.
              </p>
            ) : null}
            {!ready && (
              <p className="hint" style={{ marginTop: '0.75rem' }}>
                Indexing is required before questions and summaries. If the local model is not running, indexing and
                document download still work — only generation is unavailable.
              </p>
            )}
          </section>

          <section className="ai-card">
            <div className="sources-title">Pipeline</div>
            <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: 0, gap: '0.45rem' }}>
              {[
                { icon: 'file', label: 'Text extraction' },
                { icon: 'cpu', label: 'Local embeddings' },
                { icon: 'database', label: 'ChromaDB vectors' },
                { icon: 'spark', label: 'Qwen2.5 3B via Ollama' },
              ].map((step) => (
                <li key={step.label} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', fontSize: '0.82rem', color: 'var(--muted)' }}>
                  <Icon name={step.icon} size={14} />
                  {step.label}
                </li>
              ))}
            </ul>
          </section>
        </div>

        {/* Center: the conversation. */}
        <div className="ai-column">
          <section className="ai-card">
            <div className="panel-head">
              <h3>Conversation</h3>
              <span className="muted small">{messages.length} exchange{messages.length === 1 ? '' : 's'}</span>
            </div>

            {messages.length === 0 ? (
              <EmptyState icon="spark" title="Ask a question about this document">
                Answers are generated locally and always cite the pages they came from.
              </EmptyState>
            ) : (
              <div className="chat">
                {messages.map((m, i) => (
                  <div key={i}>
                    <div className="bubble bubble-question">
                      <div className="bubble-label">Question</div>
                      {m.q}
                    </div>
                    <div className="bubble bubble-answer" style={{ marginTop: '0.6rem' }}>
                      <div className="bubble-label">Answer · local model</div>
                      <div>{m.a}</div>
                      <SourcesBlock sources={m.sources} />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {loading === 'chat' && (
              <div className="bubble bubble-answer" style={{ marginTop: '0.6rem' }}>
                <div className="loading-line" style={{ padding: 0 }}>
                  <span className="spinner" aria-hidden="true" />
                  Preparing local AI…
                </div>
                <SkeletonText lines={2} />
              </div>
            )}

            <div className="field" style={{ marginTop: '1rem' }}>
              <label htmlFor="ai-question">Question</label>
              <textarea
                id="ai-question"
                rows={3}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="e.g. Summarize the conclusions and cite the pages."
                disabled={loading === 'chat'}
              />
            </div>
            <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
              <button
                type="button"
                className={loading === 'chat' ? 'btn-loading' : ''}
                disabled={!ready || !question || loading === 'chat'}
                onClick={ask}
              >
                <Icon name="spark" />
                {loading === 'chat' ? 'Asking local model…' : 'Ask local AI'}
              </button>
              {!ready ? <span className="hint" style={{ margin: 0 }}>Index the document to enable questions.</span> : null}
            </div>
          </section>

          <section className="ai-card">
            <div className="panel-head">
              <h3>Summary</h3>
              {loading === 'summary' ? (
                <span className="muted small">
                  <span className="spinner" style={{ display: 'inline-block', verticalAlign: '-2px' }} /> Generating…
                </span>
              ) : null}
            </div>
            {summary ? (
              <>
                <div>{summary}</div>
                <SourcesBlock sources={summarySources} />
              </>
            ) : (
              <EmptyState icon="file" title="No summary yet">
                Generate a summary once the document is indexed locally.
              </EmptyState>
            )}
          </section>
        </div>

        {/* Right: sources behind the latest answer. */}
        <div className="ai-column ai-column-sources">
          <section className="ai-card">
            <div className="panel-head">
              <h3>Sources</h3>
              <span className="muted small">{lastSources.length || '—'}</span>
            </div>
            {lastSources.length ? (
              <SourcesBlock sources={lastSources} compact />
            ) : (
              <EmptyState icon="file" title="No AI-ready documents.">
                Page references appear here after you ask a question.
              </EmptyState>
            )}
          </section>

          <section className="ai-card">
            <div className="sources-title">Privacy</div>
            <p className="hint" style={{ marginTop: 0 }}>
              Document text is extracted, embedded and answered on this machine. Nothing is sent to a third-party AI
              provider, and the stored encrypted original is never modified.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}