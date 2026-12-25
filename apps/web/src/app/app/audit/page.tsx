"use client";
import { Fragment, useMemo, useState } from "react";
import { useAudit } from "@/lib/queries";
import { fmtDate, shortId } from "@/lib/format";
import { Drawer, Empty, ErrorBox, I, Icon, Loading, PageHead, Panel, Table, btn, input, label } from "@/components/ui";
import { motion } from "framer-motion";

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

  function apply() {
    const qs = new URLSearchParams({
      ...(actor ? { actor } : {}), ...(action ? { action } : {}),
      ...(from ? { from: new Date(from).toISOString() } : {}),
      ...(to ? { to: new Date(to).toISOString() } : {}),
    }).toString();
    setApplied(qs ? `?${qs}` : "");
  }

  return (
    <>
      <PageHead title="Audit log" sub="Every mutation, quarantine release and key event — filterable" />
      <Panel className="mb-5">
        <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5">
          <div><label className={label}>Actor</label>
            <input className={input} placeholder="email or user id" value={actor}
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
            <button className={btn} onClick={apply}>Apply filters</button>
            <button className={btn} onClick={() => { setActor(""); setAction(""); setFrom(""); setTo(""); setApplied(""); }}>Reset</button>
          </div>
        </div>
      </Panel>

      <Panel>
        {audit.isLoading ? <Loading what="audit log" />
          : audit.error ? <ErrorBox error={audit.error} retry={() => void audit.refetch()} />
          : (audit.data ?? []).length === 0 ? <Empty>No audit events match these filters.</Empty>
          : <Table head={["When", "Action", "Actor", "Resource", ""]}>
              {(audit.data ?? []).map((a) => (
                <Fragment key={a.id}>
                  <tr className="hover:bg-panel2">
                    <td className="tnum whitespace-nowrap text-dim">{fmtDate(a.created_at)}</td>
                    <td className="font-mono text-xs">{a.action}</td>
                    <td className="text-dim">{a.actor ?? shortId(a.actor_id)}</td>
                    <td className="tnum text-xs text-dim">
                      {a.resource ?? ""}{a.resource_id ? ` ${shortId(a.resource_id)}` : ""}
                    </td>
                    <td className="text-right">
                      {a.detail != null && (
                        <button className="text-dim hover:text-ink" aria-label="Toggle detail"
                          onClick={() => setExpanded(expanded === a.id ? null : a.id)}>
                          <motion.span className="inline-block" animate={{ rotate: expanded === a.id ? 180 : 0 }}>
                            <Icon d={I.chev} size={14} />
                          </motion.span>
                        </button>
                      )}
                    </td>
                  </tr>
                  {expanded === a.id && (
                    <tr key={`${a.id}-detail`}>
                      <td colSpan={5} className="bg-bg">
                        <Drawer open>
                          <pre className="max-h-48 overflow-auto p-2 font-mono text-xs whitespace-pre-wrap">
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
