"use client";
import { Fragment, useMemo, useState, type FormEvent } from "react";
import { motion } from "framer-motion";
import { useAudit } from "@/lib/queries";
import { fmtDate, shortId } from "@/lib/format";
import { Drawer, Empty, ErrorBox, I, Icon, Loading, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

export default function AuditPage() {
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [applied, setApplied] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const audit = useAudit(applied);

  const actions = useMemo(
    () => [...new Set((audit.data ?? []).map((a) => a.action))].sort(), [audit.data]);
  const rows = audit.data ?? [];

  function apply() {
    const qs = new URLSearchParams({
      ...(actor ? { actor } : {}), ...(action ? { action } : {}),
      ...(from ? { from: new Date(from).toISOString() } : {}),
      ...(to ? { to: new Date(to).toISOString() } : {}),
    }).toString();
    setApplied(qs ? `?${qs}` : "");
  }
  const toggle = (id: string) => setExpanded((cur) => (cur === id ? null : id));

  return (
    <>
      <PageHead title="Audit log" sub="Every mutation, quarantine release and key event — filterable" />
      <Panel className="mb-5">
        <form className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5"
          onSubmit={(e: FormEvent) => { e.preventDefault(); apply(); }}>
          <div><label className={label}>Actor</label>
            <input className={`${input} font-mono`} placeholder="email or user id" value={actor}
              onChange={(e) => setActor(e.target.value)} /></div>
          <div><label className={label}>Action</label>
            <input className={`${input} font-mono`} placeholder="bench.quarantine_release" list="audit-actions"
              value={action} onChange={(e) => setAction(e.target.value)} />
            <datalist id="audit-actions">{actions.map((a) => <option key={a} value={a} />)}</datalist></div>
          <div><label className={label}>From</label>
            <input type="datetime-local" className={`${input} tnum`} value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div><label className={label}>To</label>
            <input type="datetime-local" className={`${input} tnum`} value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="flex items-end gap-2">
            <button type="submit" className={`${btnAccent} active:opacity-80`}>Apply filters</button>
            <button type="button" className={`${btn} active:bg-panel2`}
              onClick={() => { setActor(""); setAction(""); setFrom(""); setTo(""); setApplied(""); }}>
              Reset
            </button>
          </div>
        </form>
      </Panel>

      <Panel>
        <PanelHead title="Events"
          right={<span className="tnum text-xs text-muted">
            {audit.isLoading ? "loading…" : `${rows.length} event${rows.length === 1 ? "" : "s"}`}
          </span>} />
        {audit.isLoading ? <Loading what="audit log" />
          : audit.error ? <ErrorBox error={audit.error} retry={() => void audit.refetch()} />
          : rows.length === 0 ? <Empty>No audit events match these filters.</Empty>
          : <Table head={["When", "Action", "Actor", "Resource", ""]}>
              {rows.map((a, i) => (
                <Fragment key={a.id}>
                  <motion.tr initial="hidden" animate="show" variants={rowVariants}
                    custom={Math.min(i, 14)}
                    className={`${a.detail != null ? "cursor-pointer" : ""} hover:bg-panel2 active:bg-panel2 ${
                      expanded === a.id ? "bg-panel2" : ""}`}
                    onClick={() => { if (a.detail != null) toggle(a.id); }}>
                    <td className="tnum whitespace-nowrap text-dim">{fmtDate(a.created_at)}</td>
                    <td className="font-mono text-xs whitespace-nowrap text-ink">{a.action}</td>
                    <td className="font-mono text-xs text-dim">{a.actor ?? shortId(a.actor_id)}</td>
                    <td className="tnum text-xs whitespace-nowrap text-dim">
                      {a.resource ?? ""}{a.resource_id ? ` ${shortId(a.resource_id)}` : ""}
                    </td>
                    <td className="text-right">
                      {a.detail != null && (
                        <button className="p-1 text-dim hover:text-ink active:text-muted"
                          aria-label="Toggle detail" aria-expanded={expanded === a.id}
                          onClick={(e) => { e.stopPropagation(); toggle(a.id); }}>
                          <motion.span className="inline-block"
                            animate={{ rotate: expanded === a.id ? 180 : 0 }}
                            transition={{ duration: 0.25, ease: [0.19, 1, 0.22, 1] }}>
                            <Icon d={I.chev} size={14} />
                          </motion.span>
                        </button>
                      )}
                    </td>
                  </motion.tr>
                  {expanded === a.id && (
                    <tr key={`${a.id}-detail`}>
                      <td colSpan={5} className="bg-bg">
                        <Drawer open>
                          <pre className="max-h-48 overflow-auto p-2 font-mono text-xs leading-5 whitespace-pre-wrap text-dim">
                            {typeof a.detail === "string" ? a.detail : JSON.stringify(a.detail, null, 2)}
                          </pre>
                        </Drawer>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </Table>}
      </Panel>
    </>
  );
}
