import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AlertCircle, Bot, CheckCircle2, Clock, MessageCircle, Package, RefreshCw, TrendingUp, XCircle } from "lucide-react";

const channels = {
  all: "Toutes les sources",
  site: "Commandes site",
  direct: "WhatsApp direct",
  other: "Autres sources",
};

type Channel = Exclude<keyof typeof channels, "all">;
type Count = { name: string; received: number; confirmed: number };
type Source = Omit<Count, "name"> & {
  name: Channel; messages: number; processed: number; cancelled: number; aiCancelled: number;
};
type Data = {
  summary: Omit<Source, "name"> & {
    ongoing: number; attention: number; failed: number; rate: number | null; averageMinutes: number | null;
  };
  daily: { date: string; received: number; confirmed: number }[];
  sources: Source[];
  products: Count[];
  recent: {
    id: number; orderNumber: string; name: string; city: string; source: string; channel: Channel; status: string;
    confirmedByAi: boolean; attention: boolean; failed: boolean; cancelled: boolean; processed: boolean;
  }[];
};

const endpoint = "/api/automation/ai-dashboard";
const today = () => new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Africa/Casablanca", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const presetRange = (days: number) => {
  const end = today();
  const start = new Date(end + "T12:00:00Z");
  start.setUTCDate(start.getUTCDate() - days + 1);
  return { start: start.toISOString().slice(0, 10), end };
};
const number = new Intl.NumberFormat("fr-MA", { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("fr-MA", { style: "percent", maximumFractionDigits: 1 });
const rate = (confirmed: number, received: number) => received ? percent.format(confirmed / received) : "—";
const controlClass = "rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-800";

export default function AiConfirmationDashboard() {
  const [range, setRange] = useState(() => presetRange(30));
  const [draft, setDraft] = useState(range);
  const [source, setSource] = useState<keyof typeof channels>("all");
  const [rangeError, setRangeError] = useState("");
  const query = useQuery<Data>({
    queryKey: [endpoint, range.start, range.end, source],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ ...range, source });
      const res = await fetch(`${endpoint}?${params}`, { credentials: "include", signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Statistiques indisponibles.");
      return data;
    },
    refetchInterval: 30_000,
  });

  const applyRange = () => {
    const days = (Date.parse(draft.end) - Date.parse(draft.start)) / 86_400_000;
    if (!Number.isFinite(days) || days < 0 || days >= 366) {
      setRangeError("Sélectionnez une période valide de 366 jours maximum.");
      return;
    }
    setRangeError("");
    setRange(draft);
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-zinc-900">Dashboard Confirmation IA</h2>
        <button type="button" onClick={() => query.refetch()} aria-label="Actualiser les statistiques IA"
          className="rounded-xl border bg-white p-3 text-indigo-900 hover:bg-indigo-50">
          <RefreshCw className={`h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`} />
        </button>
      </div>
      <section className="space-y-4 rounded-2xl border bg-white p-4 sm:p-5" aria-label="Filtres des statistiques IA">
        <div className="flex flex-wrap gap-2">
          {[[1, "Aujourd’hui"], [7, "7 jours"], [30, "30 jours"]].map(([days, label]) => (
            <button type="button" key={label} onClick={() => {
              const next = presetRange(Number(days));
              setRangeError("");
              setRange(next);
              setDraft(next);
            }} className="rounded-lg border px-3 py-2 text-xs font-semibold hover:bg-indigo-50">{label}</button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-4">
          <label className="grid gap-1 text-xs font-medium text-zinc-600">
            Source
            <select value={source} onChange={e => setSource(e.target.value as keyof typeof channels)} className={controlClass}>
              {Object.entries(channels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); applyRange(); }}>
            <label className="grid gap-1 text-xs font-medium text-zinc-600">
              Du
              <input type="date" value={draft.start} onChange={e => setDraft({ ...draft, start: e.target.value })}
                className={controlClass} required />
            </label>
            <label className="grid gap-1 text-xs font-medium text-zinc-600">
              Au
              <input type="date" value={draft.end} onChange={e => setDraft({ ...draft, end: e.target.value })}
                className={controlClass} required />
            </label>
            <button type="submit" className="rounded-lg bg-indigo-900 px-4 py-2 text-sm font-semibold text-white">Appliquer</button>
          </form>
        </div>
        <p className="text-xs text-zinc-600">
          Heure du Maroc. Les commandes sont comptées à leur date de création et leurs résultats se mettent à jour ensuite.
          Un message sans commande associée au moment de sa réception compte dans WhatsApp direct.
        </p>
        {rangeError && <p role="alert" className="text-sm text-red-700">{rangeError}</p>}
      </section>
      {query.isError && <p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">{query.error.message}</p>}
      {query.isLoading && <p role="status" className="rounded-xl bg-white p-8 text-center text-zinc-600">Chargement des statistiques IA…</p>}
      {query.data && <DashboardResults data={query.data} source={source} />}
    </div>
  );
}

function DashboardResults({ data, source }: { data: Data; source: keyof typeof channels }) {
  const s = data.summary;
  const cards = [
    { label: "Messages reçus", value: number.format(s.messages), Icon: MessageCircle, color: "text-indigo-700" },
    { label: "Commandes reçues", value: number.format(s.received), Icon: Package, color: "text-indigo-700" },
    { label: "Confirmées par l’IA", value: number.format(s.confirmed), Icon: CheckCircle2, color: "text-emerald-700" },
    { label: "Taux de confirmation IA", value: rate(s.confirmed, s.received), Icon: TrendingUp, color: "text-emerald-700",
      detail: `${s.confirmed} sur ${s.received} commandes reçues` },
    { label: "Commandes annulées", value: number.format(s.cancelled), Icon: XCircle, color: "text-red-700",
      detail: `Dont ${number.format(s.aiCancelled)} via l’IA` },
    { label: "Traitées par l’IA", value: number.format(s.processed), Icon: Bot, color: "text-indigo-700",
      detail: `Dont ${number.format(s.ongoing)} en cours` },
    { label: "À reprendre", value: number.format(s.attention), Icon: AlertCircle, color: "text-amber-700",
      detail: `${number.format(s.failed)} échec(s) d’envoi` },
    { label: "Délai moyen de confirmation", value: s.averageMinutes == null ? "—" : `${number.format(s.averageMinutes)} min`,
      Icon: Clock, color: "text-indigo-700", detail: "Depuis la prise en charge IA" },
  ];
  const sources = data.sources.filter(row => source === "all" || row.name === source);

  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map(({ label, value, Icon, color, detail }) => (
          <article key={label} className="rounded-2xl border bg-white p-4">
            <div className="mb-3 flex items-start justify-between gap-2">
              <h3 className="text-xs font-semibold text-zinc-600">{label}</h3>
              <Icon aria-hidden="true" className={`h-5 w-5 shrink-0 ${color}`} />
            </div>
            <p className={`text-2xl font-bold tabular-nums ${color}`}>{value}</p>
            {detail && <p className="mt-2 text-xs text-zinc-600">{detail}</p>}
          </article>
        ))}
      </div>
      <section className="rounded-2xl border bg-white p-4 sm:p-5">
        <h3 className="mb-3 font-bold text-zinc-800">Résultats par source</h3>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-sm tabular-nums">
            <thead><tr className="border-b text-right text-xs text-zinc-600">
              <th scope="col" className="py-3 text-left">Source</th>
              <th scope="col">Messages reçus</th>
              <th scope="col">Commandes reçues</th>
              <th scope="col">Confirmées IA</th>
              <th scope="col">Annulées</th>
              <th scope="col">Taux IA</th>
            </tr></thead>
            <tbody>{sources.map(row => (
              <tr key={row.name} className="border-b text-right last:border-0">
                <th scope="row" className="py-3 pr-3 text-left font-medium">{channels[row.name]}</th>
                <td>{number.format(row.messages)}</td>
                <td>{number.format(row.received)}</td>
                <td className="font-semibold text-emerald-700">{number.format(row.confirmed)}</td>
                <td>{number.format(row.cancelled)}</td>
                <td className="font-semibold">{rate(row.confirmed, row.received)}</td>
              </tr>
            ))}</tbody>
          </table>
          {!sources.length && <p className="py-4 text-sm text-zinc-600">Aucune activité pour cette source.</p>}
        </div>
        <p className="mt-3 text-xs text-zinc-600">
          Le taux est calculé sur toutes les commandes reçues. Une commande confirmée par l’IA puis annulée figure dans les deux compteurs.
        </p>
      </section>
      <section className="rounded-2xl border bg-white p-4 sm:p-5">
        <h3 className="mb-4 font-bold text-zinc-800">Commandes reçues et confirmées par l’IA</h3>
        {s.received ? (
          <div className="h-64" role="img" aria-label="Commandes reçues et confirmées par l’IA par jour">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data.daily}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="date" tickFormatter={v => String(v).slice(5)} minTickGap={24} tick={{ fontSize: 11 }} />
                <YAxis allowDecimals={false} width={35} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend />
                <Area type="monotone" dataKey="received" name="Reçues" stroke="#4338ca" fill="#e0e7ff" />
                <Area type="monotone" dataKey="confirmed" name="Confirmées IA" stroke="#059669" fill="#d1fae5" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        ) : <p className="text-sm text-zinc-600">Aucune commande sur cette période.</p>}
      </section>
      {data.products.length > 0 && (
        <section className="rounded-2xl border bg-white p-4 sm:p-5">
          <h3 className="mb-3 font-bold text-zinc-800">Top 10 produits</h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[360px] text-sm tabular-nums">
              <thead><tr className="border-b text-right text-xs text-zinc-600">
                <th scope="col" className="py-3 text-left">Produit</th>
                <th scope="col">Reçues</th><th scope="col">Confirmées IA</th><th scope="col">Taux IA</th>
              </tr></thead>
              <tbody>{data.products.map(row => (
                <tr key={row.name} className="border-b text-right last:border-0">
                  <th scope="row" dir="auto" className="py-3 pr-3 text-left font-medium">{row.name}</th>
                  <td>{number.format(row.received)}</td>
                  <td>{number.format(row.confirmed)}</td>
                  <td>{rate(row.confirmed, row.received)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}
      {data.recent.length > 0 && (
        <section className="rounded-2xl border bg-white p-4 sm:p-5">
          <h3 className="mb-3 font-bold text-zinc-800">Dernières commandes</h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-sm">
              <thead><tr className="border-b text-xs text-zinc-600">
                <th scope="col" className="py-3">Commande</th><th scope="col">Client / ville</th>
                <th scope="col">Source</th><th scope="col">Statut commande</th><th scope="col">Suivi IA</th>
              </tr></thead>
              <tbody>{data.recent.map(row => {
                let followUp = row.processed ? "En cours" : "Aucune réponse IA";
                if (row.failed) followUp = "Échec d’envoi";
                if (row.attention) followUp = "À reprendre";
                if (row.confirmedByAi) followUp = "Confirmée IA";
                if (row.cancelled) followUp = row.confirmedByAi ? "Confirmée IA puis annulée" : "Annulée";
                return (
                  <tr key={row.id} className="border-b last:border-0">
                    <th scope="row" className="py-3 pr-2 font-semibold text-indigo-700">{row.orderNumber}</th>
                    <td><p dir="auto">{row.name}</p><p className="text-xs text-zinc-600">{row.city}</p></td>
                    <td className="text-xs">{channels[row.channel]}{row.channel === "site" && row.source && <p>{row.source}</p>}</td>
                    <td className="text-xs">{row.status}</td>
                    <td className="text-xs font-medium">{followUp}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
