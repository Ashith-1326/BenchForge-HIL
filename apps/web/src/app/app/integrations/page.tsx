"use client";
import { useState, type FormEvent } from "react";
import { motion } from "framer-motion";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_URL, del, get, post } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import { asList, type ApiKey } from "@/lib/types";
import { ago, fmtDate } from "@/lib/format";
import { CopyBtn, Empty, ErrorBox, Loading, Modal, PageHead, PanelHead, Table, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

const SCOPES = ["read", "write", "agent", "admin"] as const;

export default function IntegrationsPage() {
  const org = useAuth((s) => s.org);
  const qc = useQueryClient();
  const keys = useQuery({
    queryKey: ["api-keys"], queryFn: async () => asList<ApiKey>(await get("/api-keys")),
  });
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["read"]);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => post<ApiKey & { key: string }>("/api-keys", { name, scopes }),
    onSuccess: (d) => {
      setShownKey(d.key ?? "(key not returned by API)");
      setName("");
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/api-keys/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["api-keys"] }),
  });

  const webhooks = [
    { name: "GitHub", url: `${API_URL}/api/v1/webhooks/github`, hint: "push / PR → queue regression run" },
    { name: "GitLab", url: `${API_URL}/api/v1/webhooks/gitlab`, hint: "pipeline hook → queue regression run" },
    { name: "Stripe", url: `${API_URL}/api/v1/webhooks/stripe`, hint: "billing events (managed by platform)" },
  ];
  const installCmd =
    `curl -fsSL ${API_URL}/agent/install.sh | BENCHFORGE_API_KEY=bf_live_… ` +
    `API_URL=${API_URL} ORG_SLUG=${org?.slug ?? "<org-slug>"} BENCH_NAME=bench-01 ADAPTER=virtual sh`;
  const keyRows = keys.data ?? [];

  return (
    <>
      <PageHead title="Integrations" sub="Webhooks, API keys and bench agent enrollment" />

      <div className="grid gap-px border border-line bg-line">
        <section className="min-w-0 bg-panel">
          <PanelHead title="Agent install" />
          <div className="flex flex-wrap items-start gap-3 px-4 py-3">
            <code className="tnum min-w-0 flex-1 border border-line bg-bg px-3 py-2 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-ink">
              {installCmd}
            </code>
            <CopyBtn text={installCmd} label="Copy command" />
          </div>
          <p className="px-4 pb-3 text-xs text-dim">
            Create an <span className="font-mono">agent</span>-scoped key below, substitute it for
            <span className="font-mono"> bf_live_…</span>, and run on the bench host. The agent registers
            itself, heartbeats, and streams telemetry at 20 Hz.
          </p>
        </section>

        <section className="min-w-0 bg-panel">
          <PanelHead title="Webhook endpoints" />
          <Table head={["Source", "URL", "Purpose", ""]}>
            {webhooks.map((w, i) => (
              <motion.tr key={w.name} initial="hidden" animate="show" variants={rowVariants} custom={i}
                className="hover:bg-panel2">
                <td className="font-medium whitespace-nowrap">{w.name}</td>
                <td className="tnum max-w-md truncate text-xs text-dim" title={w.url}>{w.url}</td>
                <td className="text-dim">{w.hint}</td>
                <td className="text-right"><CopyBtn text={w.url} /></td>
              </motion.tr>
            ))}
          </Table>
        </section>

        <section className="min-w-0 bg-panel">
          <PanelHead title="API keys"
            right={<span className="text-xs text-muted">owner role required</span>} />
          <form className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3"
            onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
            <div className="min-w-48 flex-1"><label className={label}>Key name</label>
              <input className={`${input} font-mono`} required placeholder="ci-runner / bench-agent-lab3"
                value={name} onChange={(e) => setName(e.target.value)} /></div>
            <fieldset>
              <legend className={label}>Scopes</legend>
              <div className="flex gap-1">
                {SCOPES.map((s) => {
                  const on = scopes.includes(s);
                  return (
                    <button type="button" key={s} aria-pressed={on}
                      className={`${btn} font-mono text-xs active:bg-panel2 ${on
                        ? "border-ink bg-panel2 text-ink"
                        : "text-dim hover:text-ink"}`}
                      onClick={() => setScopes(on ? scopes.filter((x) => x !== s) : [...scopes, s])}>
                      {s}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <button className={`${btnAccent} active:opacity-80`} disabled={create.isPending || scopes.length === 0}>
              {create.isPending ? "Creating…" : "Create key"}
            </button>
            {create.error && <p role="alert" className="w-full text-sm text-bad">{create.error.message}</p>}
          </form>
          {keys.isLoading ? <Loading what="API keys" />
            : keys.error ? <ErrorBox error={keys.error} retry={() => void keys.refetch()} />
            : keyRows.length === 0 ? <Empty>No API keys yet.</Empty>
            : <Table head={["Name", "Prefix", "Scopes", "Created", "Last used", ""]}>
                {keyRows.map((k, i) => (
                  <motion.tr key={k.id} initial="hidden" animate="show" variants={rowVariants}
                    custom={Math.min(i, 14)} className="hover:bg-panel2">
                    <td className="font-medium">{k.name}</td>
                    <td className="tnum text-xs whitespace-nowrap text-dim">{k.prefix ?? "bf_live_…"}</td>
                    <td className="font-mono text-xs text-dim">{(k.scopes ?? []).join(" ") || "—"}</td>
                    <td className="tnum whitespace-nowrap text-dim">{fmtDate(k.created_at)}</td>
                    <td className="tnum whitespace-nowrap text-dim">{ago(k.last_used_at)}</td>
                    <td className="text-right">
                      <button className={`${btn} text-bad hover:border-bad/60 active:bg-panel2`}
                        disabled={revoke.isPending}
                        onClick={() => { if (confirm(`Revoke key "${k.name}"? Agents using it will disconnect.`)) revoke.mutate(k.id); }}>
                        Revoke
                      </button>
                    </td>
                  </motion.tr>
                ))}
              </Table>}
          {revoke.error && <p role="alert" className="px-4 py-2 text-sm text-bad">{revoke.error.message}</p>}
        </section>
      </div>

      {shownKey && (
        <Modal title="API key created — shown once" onClose={() => setShownKey(null)}>
          <p className="mb-3 text-sm text-dim">
            Copy it now. Only a SHA-256 hash is stored server-side; it cannot be shown again.
          </p>
          <code className="tnum block border border-line bg-bg px-3 py-2 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-ink">
            {shownKey}
          </code>
          <div className="mt-4 flex justify-end gap-2">
            <CopyBtn text={shownKey} label="Copy key" />
            <button className={`${btnAccent} active:opacity-80`} onClick={() => setShownKey(null)}>Done</button>
          </div>
        </Modal>
      )}
    </>
  );
}
