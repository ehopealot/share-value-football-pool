import { useCallback, type ComponentType } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { api, ApiError, survivorErrorMessage } from "../api";
import { useSurvivorRead, type SurvivorPoolProps } from "../survivor";
import { Layout } from "./Layout";
import { ErrorSummary } from "./Status";

type Pages = { share?: ComponentType; survivor: ComponentType<SurvivorPoolProps> };

/** The gate is authoritative for routing; the Survivor member read separately authorizes data and controls. */
export function PoolFormatPage(pages: Pages) {
  const { slug = "" } = useParams();
  const { pathname } = useLocation();
  return <PoolFormatEntry key={pathname} slug={slug} {...pages}/>;
}

function PoolFormatEntry({ slug, share: Share, survivor: Survivor }: Pages & { slug: string }) {
  const location = useLocation();
  const load = useCallback(async () => {
    const gate = await api.gate(slug);
    return { gate, view: gate.membership === "member" && gate.poolType === "survivor" ? await api.survivorPoolView(slug) : undefined };
  }, [slug]);
  const { data, error, loading, refresh } = useSurvivorRead(load);
  if (error instanceof ApiError && error.status === 401) return <Navigate replace to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`}/>;
  if (error) return <Layout><h1>Pool unavailable</h1><ErrorSummary message={survivorErrorMessage(error)}/><button type="button" onClick={refresh}>Retry pool</button> <Link to="/">Return home</Link></Layout>;
  if (!data) return <Layout>{loading ? <p role="status">Loading pool…</p> : <p>Sign in to view this pool.</p>}</Layout>;
  if (data.gate.membership !== "member") return <Navigate replace to={`/p/${slug}`}/>;
  if (data.view) return <Layout><Survivor key={data.view.currentMember.memberId} view={data.view} slug={slug} refreshPool={refresh}/></Layout>;
  return Share ? <Share/> : <Navigate replace to={`/p/${slug}/overview`}/>;
}
