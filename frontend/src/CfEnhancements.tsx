import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Cloud,
  CloudOff,
  Code2,
  GitBranch,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { InterfaceStyle } from "./InterfaceStyle";
import { usePageSearch } from "./PageSearch";

export type CfSubView = "zones" | "workers" | "routes" | "github" | "upsert";

export interface CfAccountItem {
  id: number;
  alias: string;
  api_key: string;
  provider?: string;
}

export interface CfZoneLite {
  id: number;
  account_id: number;
  account_alias?: string;
  full_domain: string;
  remote_id?: string | null;
  status?: string;
}

export interface WorkerCustomDomainItem {
  id: string;
  zone_id: string;
  zone_name: string;
  hostname: string;
  service: string;
  environment: string;
  account_id: number;
  account_alias?: string;
  cf_account_id?: string;
}

interface WorkerScriptItem {
  id: string;
  created_on: string;
  modified_on: string;
  etag: string;
  usage_model: string;
  handlers?: string[];
  compatibility_date?: string;
}

interface WorkerAccountGroup {
  account_id: number;
  alias: string;
  cf_account_id: string;
  subdomain: string;
  items: WorkerScriptItem[];
  custom_domains: Array<{
    id: string;
    zone_id: string;
    zone_name: string;
    hostname: string;
    service: string;
    environment: string;
  }>;
  error?: string;
}

interface WorkerRouteItem {
  id: string;
  pattern: string;
  script: string;
}

interface DnsRecordRow {
  id: string | number;
  type: string;
  name: string;
  content: string;
  ttl: number;
  priority?: number | null;
  proxied?: boolean;
}

interface RedirectRuleItem {
  id: string;
  description: string;
  expression: string;
  enabled: boolean;
  status_code: number;
  target_url: string;
  is_dynamic?: boolean;
  preserve_query_string: boolean;
}

export interface OpenWorkerRequest {
  accountId: number;
  cfAccountId?: string;
  scriptName: string;
  nonce: number;
}

interface CfEnhancementsProps {
  subView: Exclude<CfSubView, "zones">;
  styleMode: InterfaceStyle;
  accountFilter: string;
  cfSort: string;
  cfAccounts: CfAccountItem[];
  cfZones: CfZoneLite[];
  openWorkerRequest?: OpenWorkerRequest | null;
  onConsumeOpenWorker?: () => void;
  onWorkerDomainsChanged?: () => void;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  showToast: (type: "success" | "error" | "info" | "warning", message: string) => void;
  onGoAccounts: () => void;
}

export function CfEnhancements({
  subView,
  styleMode,
  accountFilter,
  cfSort,
  cfAccounts,
  cfZones,
  openWorkerRequest,
  onConsumeOpenWorker,
  onWorkerDomainsChanged,
  apiFetch,
  showToast,
  onGoAccounts,
}: CfEnhancementsProps) {
  const { query } = usePageSearch();
  const normalizedQuery = query.trim().toLowerCase();

  // 当前写操作默认目标账号（顶部选单账号时跟随，选全部时可自选）
  const singleAccountId = accountFilter !== "all" ? accountFilter : "";
  const [writeAccountId, setWriteAccountId] = useState<string>(() =>
    singleAccountId || (cfAccounts[0] ? String(cfAccounts[0].id) : "")
  );
  useEffect(() => {
    if (singleAccountId) {
      setWriteAccountId(singleAccountId);
    } else if (!writeAccountId || !cfAccounts.some((a) => String(a.id) === writeAccountId)) {
      setWriteAccountId(cfAccounts[0] ? String(cfAccounts[0].id) : "");
    }
  }, [singleAccountId, cfAccounts]);

  // 凭证诊断
  const [verifying, setVerifying] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<Record<string, unknown> | null>(null);

  // Workers 分组数据（支持 all / 单账号）
  const [workersLoading, setWorkersLoading] = useState(false);
  const [workersError, setWorkersError] = useState("");
  const [workerGroups, setWorkerGroups] = useState<WorkerAccountGroup[]>([]);
  const [collapsedWorkerGroups, setCollapsedWorkerGroups] = useState<Set<number>>(new Set());
  const [selectedWorkerKey, setSelectedWorkerKey] = useState<string>("");

  // Worker 源码编辑器弹窗
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorAccountId, setEditorAccountId] = useState<number>(0);
  const [editorCfAccountId, setEditorCfAccountId] = useState<string>("");
  const [editorName, setEditorName] = useState("");
  const [editorFormat, setEditorFormat] = useState<"auto" | "esm" | "sw">("auto");
  const [editorCompatDate, setEditorCompatDate] = useState("2025-01-01");
  const [editorCode, setEditorCode] = useState("");
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorLoadingCode, setEditorLoadingCode] = useState(false);

  // Workers 自定义域绑定 + 路径路由
  const [customDomainsLoading, setCustomDomainsLoading] = useState(false);
  const [customDomains, setCustomDomains] = useState<WorkerCustomDomainItem[]>([]);
  const [bindDomainModalOpen, setBindDomainModalOpen] = useState(false);
  const [bindDomainAcctId, setBindDomainAcctId] = useState<string>("");
  const [bindDomainZoneId, setBindDomainZoneId] = useState<string>("");
  const [bindDomainHost, setBindDomainHost] = useState<string>("");
  const [bindDomainService, setBindDomainService] = useState<string>("");
  const [bindingDomain, setBindingDomain] = useState(false);

  // 高级路径路由（可折叠次区）
  const visibleZones = useMemo(
    () =>
      cfZones.filter(
        (z) =>
          Boolean(z.remote_id) &&
          (accountFilter === "all" || String(z.account_id) === accountFilter)
      ),
    [cfZones, accountFilter]
  );
  const [routeZoneNumericId, setRouteZoneNumericId] = useState<string>("");
  useEffect(() => {
    if (visibleZones.length > 0 && !visibleZones.some((z) => String(z.id) === routeZoneNumericId)) {
      setRouteZoneNumericId(String(visibleZones[0].id));
    } else if (visibleZones.length === 0) {
      setRouteZoneNumericId("");
    }
  }, [visibleZones, routeZoneNumericId]);
  const activeRouteZone = useMemo(
    () => visibleZones.find((z) => String(z.id) === routeZoneNumericId) || null,
    [visibleZones, routeZoneNumericId]
  );
  const [routesLoading, setRoutesLoading] = useState(false);
  const [routesError, setRoutesError] = useState("");
  const [routes, setRoutes] = useState<WorkerRouteItem[]>([]);
  const [newRoutePattern, setNewRoutePattern] = useState("");
  const [newRouteScript, setNewRouteScript] = useState("");
  const [creatingRoute, setCreatingRoute] = useState(false);

  // GitHub 一键部署 Worker
  const [ghRepoUrl, setGhRepoUrl] = useState("");
  const [ghBranch, setGhBranch] = useState("main");
  const [ghWorkerName, setGhWorkerName] = useState("");
  const [ghEntryOverride, setGhEntryOverride] = useState("");
  const [ghToken, setGhToken] = useState("");
  const [ghFormat, setGhFormat] = useState<"auto" | "esm" | "sw">("auto");
  const [ghCompatDate, setGhCompatDate] = useState("2025-01-01");
  const [ghCustomZoneId, setGhCustomZoneId] = useState("");
  const [ghCustomHost, setGhCustomHost] = useState("");
  const [ghRouteZoneId, setGhRouteZoneId] = useState("");
  const [ghRoutePattern, setGhRoutePattern] = useState("");
  const [ghVarsText, setGhVarsText] = useState("");
  const [ghDeploying, setGhDeploying] = useState(false);
  const [ghResult, setGhResult] = useState<{
    id?: string;
    format?: string;
    entry?: string;
    size?: number;
    bound_domain?: string;
    bound_route?: string;
    steps?: string[];
    error?: string;
  } | null>(null);

  // 快捷 DNS 解析管理（直接按域名查看/新增/编辑/删除/切换橙灰云 + 301/302 重定向 + 折叠 Upsert）
  const [quickZoneQuery, setQuickZoneQuery] = useState("");
  const [quickZoneNumericId, setQuickZoneNumericId] = useState<string>("");
  const filteredQuickZones = useMemo(() => {
    const kw = quickZoneQuery.trim().toLowerCase();
    if (!kw) return visibleZones;
    return visibleZones.filter(
      (z) =>
        z.full_domain.toLowerCase().includes(kw) ||
        (z.account_alias || "").toLowerCase().includes(kw)
    );
  }, [visibleZones, quickZoneQuery]);
  useEffect(() => {
    if (visibleZones.length > 0 && !visibleZones.some((z) => String(z.id) === quickZoneNumericId)) {
      setQuickZoneNumericId(String(visibleZones[0].id));
    } else if (visibleZones.length === 0) {
      setQuickZoneNumericId("");
    }
  }, [visibleZones, quickZoneNumericId]);
  const activeQuickZone = useMemo(
    () => visibleZones.find((z) => String(z.id) === quickZoneNumericId) || null,
    [visibleZones, quickZoneNumericId]
  );

  // 301 / 302 重定向规则
  const [redirectRules, setRedirectRules] = useState<RedirectRuleItem[]>([]);
  const [redirectsLoading, setRedirectsLoading] = useState(false);
  const [redirectsError, setRedirectsError] = useState("");
  const [redirSourceHost, setRedirSourceHost] = useState("");
  const [redirSourcePath, setRedirSourcePath] = useState("");
  const [redirTargetUrl, setRedirTargetUrl] = useState("");
  const [redirStatusCode, setRedirStatusCode] = useState<301 | 302>(301);
  const [redirPreserveQuery, setRedirPreserveQuery] = useState(true);
  const [redirSaving, setRedirSaving] = useState(false);
  const [quickRecords, setQuickRecords] = useState<DnsRecordRow[]>([]);
  const [quickRecordsLoading, setQuickRecordsLoading] = useState(false);
  const [quickRecordsError, setQuickRecordsError] = useState("");
  const [quickAddType, setQuickAddType] = useState("A");
  const [quickAddName, setQuickAddName] = useState("");
  const [quickAddContent, setQuickAddContent] = useState("");
  const [quickAddTtl, setQuickAddTtl] = useState("1");
  const [quickAddProxied, setQuickAddProxied] = useState(false);
  const [quickSaving, setQuickSaving] = useState(false);
  const [editingRecId, setEditingRecId] = useState<string | null>(null);
  const [editRecType, setEditRecType] = useState("A");
  const [editRecName, setEditRecName] = useState("");
  const [editRecContent, setEditRecContent] = useState("");
  const [editRecTtl, setEditRecTtl] = useState("1");
  const [editRecProxied, setEditRecProxied] = useState(false);

  // 折叠区：单条 A/AAAA 快速覆盖 (Upsert API)
  const [upsertZone, setUpsertZone] = useState("");
  const [upsertRecordName, setUpsertRecordName] = useState("");
  const [upsertType, setUpsertType] = useState<"A" | "AAAA">("A");
  const [upsertIp, setUpsertIp] = useState("");
  const [upsertTtl, setUpsertTtl] = useState("300");
  const [upsertProxied, setUpsertProxied] = useState(false);
  const [upsertSubmitting, setUpsertSubmitting] = useState(false);
  const [upsertResult, setUpsertResult] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (activeQuickZone && !upsertZone) {
      setUpsertZone(activeQuickZone.full_domain);
    }
  }, [activeQuickZone]);

  // Esc 关闭弹窗
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editorOpen) setEditorOpen(false);
      else if (bindDomainModalOpen) setBindDomainModalOpen(false);
      else if (verifyInfo) setVerifyInfo(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editorOpen, bindDomainModalOpen, verifyInfo]);

  const loadWorkers = async () => {
    setWorkersLoading(true);
    setWorkersError("");
    try {
      const res = await apiFetch(`/api/cf/workers?account_id=${encodeURIComponent(accountFilter || "all")}`);
      const data = await res.json();
      if (res.ok && data.success) {
        const groups: WorkerAccountGroup[] = Array.isArray(data.groups) ? data.groups : [];
        setWorkerGroups(groups);
        const firstGroup = groups.find((g) => g.items.length > 0);
        if (firstGroup && !selectedWorkerKey) {
          setSelectedWorkerKey(`${firstGroup.account_id}:${firstGroup.items[0].id}`);
        }
      } else {
        setWorkersError(data.message || "读取 Workers 列表失败");
      }
    } catch {
      setWorkersError("读取 Workers 列表网络异常");
    } finally {
      setWorkersLoading(false);
    }
  };

  const loadCustomDomains = async () => {
    setCustomDomainsLoading(true);
    try {
      const res = await apiFetch(`/api/cf/workers/domains?account_id=${encodeURIComponent(accountFilter || "all")}`);
      const data = await res.json();
      if (res.ok && data.success) {
        setCustomDomains(Array.isArray(data.items) ? data.items : []);
      }
    } catch {
      // ignore
    } finally {
      setCustomDomainsLoading(false);
    }
  };

  const loadRoutes = async () => {
    if (!activeRouteZone?.remote_id) return;
    setRoutesLoading(true);
    setRoutesError("");
    try {
      const res = await apiFetch(
        `/api/cf/routes?account_id=${activeRouteZone.account_id}&zone_id=${encodeURIComponent(activeRouteZone.remote_id)}`
      );
      const data = await res.json();
      if (res.ok && data.success) {
        setRoutes(Array.isArray(data.items) ? data.items : []);
      } else {
        setRoutes([]);
        setRoutesError(data.message || "读取路径路由失败");
      }
    } catch {
      setRoutesError("读取路径路由网络异常");
    } finally {
      setRoutesLoading(false);
    }
  };

  const loadQuickRecords = async (zone: CfZoneLite | null = activeQuickZone) => {
    if (!zone) {
      setQuickRecords([]);
      return;
    }
    setQuickRecordsLoading(true);
    setQuickRecordsError("");
    try {
      const res = await apiFetch(`/api/domains/${zone.id}/dns?refresh=1`);
      const data = await res.json();
      if (res.ok && data.success) {
        setQuickRecords(Array.isArray(data.records) ? data.records : []);
      } else {
        setQuickRecordsError(data.message || "读取解析记录失败");
      }
    } catch {
      setQuickRecordsError("读取解析记录网络异常");
    } finally {
      setQuickRecordsLoading(false);
    }
  };

  const loadRedirectRules = async (zone: CfZoneLite | null = activeQuickZone) => {
    if (!zone?.remote_id) {
      setRedirectRules([]);
      setRedirectsError("");
      return;
    }
    setRedirectsLoading(true);
    setRedirectsError("");
    try {
      const res = await apiFetch(
        `/api/cf/redirects?account_id=${zone.account_id}&zone_id=${encodeURIComponent(zone.remote_id)}`
      );
      const data = await res.json();
      if (res.ok && data.success) {
        setRedirectRules(Array.isArray(data.items) ? data.items : []);
      } else {
        setRedirectRules([]);
        setRedirectsError(data.message || "读取重定向规则失败");
      }
    } catch {
      setRedirectsError("读取重定向规则网络异常");
    } finally {
      setRedirectsLoading(false);
    }
  };

  useEffect(() => {
    if (subView === "workers") {
      void loadWorkers();
    } else if (subView === "routes") {
      void loadCustomDomains();
      if (workerGroups.length === 0) void loadWorkers();
    } else if (subView === "upsert") {
      void loadQuickRecords(activeQuickZone);
      void loadRedirectRules(activeQuickZone);
    }
  }, [subView, accountFilter]);

  useEffect(() => {
    if (subView === "upsert" && activeQuickZone) {
      setRedirSourceHost(activeQuickZone.full_domain);
      void loadQuickRecords(activeQuickZone);
      void loadRedirectRules(activeQuickZone);
    }
  }, [quickZoneNumericId]);

  // 响应从域名列表/Zones 一键跳转打开特定 Worker 编辑器
  useEffect(() => {
    if (!openWorkerRequest) return;
    void openEditWorker(
      openWorkerRequest.accountId,
      openWorkerRequest.cfAccountId || "",
      openWorkerRequest.scriptName
    );
    onConsumeOpenWorker?.();
  }, [openWorkerRequest?.nonce]);

  const openNewWorkerEditor = () => {
    const acctId = Number(writeAccountId || cfAccounts[0]?.id || 0);
    const group = workerGroups.find((g) => g.account_id === acctId);
    setEditorAccountId(acctId);
    setEditorCfAccountId(group?.cf_account_id || "");
    setEditorName("");
    setEditorFormat("auto");
    setEditorCompatDate("2025-01-01");
    setEditorCode(
      "export default {\n  async fetch(request, env, ctx) {\n    return new Response('Hello from DNSHE-Panel Worker');\n  }\n};\n"
    );
    setEditorOpen(true);
  };

  const openEditWorker = async (accountId: number, cfAccountId: string, name: string) => {
    setEditorAccountId(accountId);
    setEditorCfAccountId(cfAccountId);
    setEditorName(name);
    setEditorFormat("auto");
    setEditorCompatDate("2025-01-01");
    setEditorCode("");
    setEditorOpen(true);
    setEditorLoadingCode(true);
    try {
      const res = await apiFetch(
        `/api/cf/workers/script?account_id=${accountId}&cf_account_id=${encodeURIComponent(cfAccountId)}&script_name=${encodeURIComponent(name)}`
      );
      const data = await res.json();
      if (res.ok && data.success) {
        setEditorCode(String(data.code || ""));
        if (data.cf_account_id) setEditorCfAccountId(String(data.cf_account_id));
      } else {
        showToast("error", data.message || "读取 Worker 源码失败");
      }
    } catch {
      showToast("error", "读取 Worker 源码网络异常");
    } finally {
      setEditorLoadingCode(false);
    }
  };

  const handleDeployEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editorAccountId || !editorName.trim() || !editorCode.trim()) return;
    setEditorSaving(true);
    try {
      const res = await apiFetch("/api/cf/workers/script", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: editorAccountId,
          cf_account_id: editorCfAccountId,
          script_name: editorName.trim(),
          module_format: editorFormat,
          compatibility_date: editorCompatDate,
          code: editorCode,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `Worker [${data.id}] 部署成功 (${data.format})`);
        setEditorOpen(false);
        void loadWorkers();
      } else {
        showToast("error", data.message || "部署 Worker 失败");
      }
    } catch {
      showToast("error", "部署 Worker 网络异常");
    } finally {
      setEditorSaving(false);
    }
  };

  const handleDeleteWorker = async (accountId: number, cfAccountId: string, name: string) => {
    if (!confirm(`确定永久删除 Cloudflare Worker「${name}」吗？`)) return;
    try {
      const res = await apiFetch(
        `/api/cf/workers/script?account_id=${accountId}&cf_account_id=${encodeURIComponent(cfAccountId)}&script_name=${encodeURIComponent(name)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `已删除 Worker ${name}`);
        void loadWorkers();
      } else {
        showToast("error", data.message || "删除 Worker 失败");
      }
    } catch {
      showToast("error", "删除 Worker 网络异常");
    }
  };

  const handleVerifyAccount = async (accountId: number) => {
    setVerifying(true);
    try {
      const res = await apiFetch(`/api/cf/accounts/${accountId}/verify`, { method: "POST" });
      setVerifyInfo(await res.json());
    } catch {
      showToast("error", "凭证诊断请求失败");
    } finally {
      setVerifying(false);
    }
  };

  const handleBindCustomDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bindDomainAcctId || !bindDomainZoneId || !bindDomainHost.trim() || !bindDomainService.trim()) return;
    setBindingDomain(true);
    try {
      const res = await apiFetch("/api/cf/workers/domains", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: Number(bindDomainAcctId),
          zone_id: bindDomainZoneId,
          hostname: bindDomainHost.trim(),
          service: bindDomainService.trim(),
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `已绑定 ${data.domain?.hostname || bindDomainHost} → ${bindDomainService}`);
        setBindDomainModalOpen(false);
        setBindDomainHost("");
        void loadCustomDomains();
        onWorkerDomainsChanged?.();
      } else {
        showToast("error", data.message || "绑定自定义域名失败");
      }
    } catch {
      showToast("error", "绑定自定义域名网络异常");
    } finally {
      setBindingDomain(false);
    }
  };

  const handleDeleteCustomDomain = async (item: WorkerCustomDomainItem) => {
    if (!confirm(`确定解绑 Worker 自定义域名「${item.hostname}」吗？`)) return;
    try {
      const res = await apiFetch(
        `/api/cf/workers/domains?account_id=${item.account_id}&domain_id=${encodeURIComponent(item.id)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `已解绑 ${item.hostname}`);
        void loadCustomDomains();
        onWorkerDomainsChanged?.();
      } else {
        showToast("error", data.message || "解绑失败");
      }
    } catch {
      showToast("error", "解绑网络异常");
    }
  };

  const handleCreateRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRouteZone?.remote_id || !newRoutePattern.trim() || !newRouteScript.trim()) return;
    setCreatingRoute(true);
    try {
      const res = await apiFetch("/api/cf/routes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: activeRouteZone.account_id,
          zone_id: activeRouteZone.remote_id,
          pattern: newRoutePattern.trim(),
          script_name: newRouteScript.trim(),
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", "路径路由已绑定");
        setNewRoutePattern("");
        void loadRoutes();
      } else {
        showToast("error", data.message || "绑定路由失败");
      }
    } catch {
      showToast("error", "绑定路由网络异常");
    } finally {
      setCreatingRoute(false);
    }
  };

  const handleDeleteRoute = async (routeId: string) => {
    if (!activeRouteZone?.remote_id) return;
    try {
      const res = await apiFetch(
        `/api/cf/routes?account_id=${activeRouteZone.account_id}&zone_id=${encodeURIComponent(activeRouteZone.remote_id)}&route_id=${encodeURIComponent(routeId)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", "已解绑路由");
        void loadRoutes();
      } else {
        showToast("error", data.message || "解绑路由失败");
      }
    } catch {
      showToast("error", "解绑路由网络异常");
    }
  };

  const handleGithubDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!writeAccountId || !ghRepoUrl.trim()) return;
    setGhDeploying(true);
    setGhResult(null);
    const vars: Record<string, string> = {};
    for (const line of ghVarsText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }
    try {
      const res = await apiFetch("/api/cf/workers/deploy-github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: Number(writeAccountId),
          repo_url: ghRepoUrl.trim(),
          branch: ghBranch.trim() || "main",
          worker_name: ghWorkerName.trim(),
          entry_override: ghEntryOverride.trim(),
          github_token: ghToken.trim(),
          module_format: ghFormat,
          compatibility_date: ghCompatDate.trim(),
          vars: Object.keys(vars).length > 0 ? vars : undefined,
          custom_domain_zone_id: ghCustomZoneId || undefined,
          custom_domain_hostname: ghCustomHost.trim() || undefined,
          route_zone_id: ghRouteZoneId || undefined,
          route_pattern: ghRoutePattern.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setGhResult(data);
        showToast("success", `GitHub Worker [${data.id}] 部署成功`);
        if (data.bound_domain) onWorkerDomainsChanged?.();
      } else {
        setGhResult({ error: data.message || "GitHub 部署失败" });
        showToast("error", data.message || "GitHub 部署失败");
      }
    } catch {
      setGhResult({ error: "请求发生网络异常" });
      showToast("error", "GitHub 部署网络异常");
    } finally {
      setGhDeploying(false);
    }
  };

  // 快捷 DNS：新增 / 切换橙灰云 / 编辑 / 删除
  const handleQuickAddRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeQuickZone || !quickAddContent.trim()) return;
    setQuickSaving(true);
    try {
      const supportsProxy = ["A", "AAAA", "CNAME"].includes(quickAddType);
      const res = await apiFetch(`/api/domains/${activeQuickZone.id}/dns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: quickAddType,
          name: quickAddName.trim() || "@",
          content: quickAddContent.trim(),
          ttl: supportsProxy && quickAddProxied ? 1 : Number(quickAddTtl) || 1,
          proxied: supportsProxy ? quickAddProxied : false,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", "解析记录已添加");
        setQuickAddName("");
        setQuickAddContent("");
        void loadQuickRecords(activeQuickZone);
      } else {
        showToast("error", data.message || "添加记录失败");
      }
    } catch {
      showToast("error", "添加记录网络异常");
    } finally {
      setQuickSaving(false);
    }
  };

  const handleToggleProxied = async (rec: DnsRecordRow) => {
    if (!activeQuickZone) return;
    if (!["A", "AAAA", "CNAME"].includes(rec.type)) return;
    const nextProxied = !rec.proxied;
    try {
      const res = await apiFetch(`/api/domains/${activeQuickZone.id}/dns/${encodeURIComponent(String(rec.id))}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: rec.type,
          name: rec.name,
          content: rec.content,
          ttl: nextProxied ? 1 : rec.ttl || 300,
          proxied: nextProxied,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `${rec.name} 已切换为${nextProxied ? "橙云代理" : "灰云仅 DNS"}`);
        setQuickRecords((prev) =>
          prev.map((x) => (String(x.id) === String(rec.id) ? { ...x, proxied: nextProxied, ttl: nextProxied ? 1 : x.ttl } : x))
        );
      } else {
        showToast("error", data.message || "切换代理状态失败");
      }
    } catch {
      showToast("error", "切换代理状态网络异常");
    }
  };

  const handleSaveEditRecord = async () => {
    if (!activeQuickZone || !editingRecId) return;
    const supportsProxy = ["A", "AAAA", "CNAME"].includes(editRecType);
    setQuickSaving(true);
    try {
      const res = await apiFetch(`/api/domains/${activeQuickZone.id}/dns/${encodeURIComponent(editingRecId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: editRecType,
          name: editRecName.trim() || "@",
          content: editRecContent.trim(),
          ttl: supportsProxy && editRecProxied ? 1 : Number(editRecTtl) || 1,
          proxied: supportsProxy ? editRecProxied : false,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", "解析记录已更新");
        setEditingRecId(null);
        void loadQuickRecords(activeQuickZone);
      } else {
        showToast("error", data.message || "更新解析记录失败");
      }
    } catch {
      showToast("error", "更新解析记录网络异常");
    } finally {
      setQuickSaving(false);
    }
  };

  const handleDeleteQuickRecord = async (rec: DnsRecordRow) => {
    if (!activeQuickZone) return;
    if (!confirm(`确定删除 ${rec.type} 记录「${rec.name} -> ${rec.content}」吗？`)) return;
    try {
      const res = await apiFetch(`/api/domains/${activeQuickZone.id}/dns/${encodeURIComponent(String(rec.id))}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", "已删除解析记录");
        setQuickRecords((prev) => prev.filter((x) => String(x.id) !== String(rec.id)));
      } else {
        showToast("error", data.message || "删除解析记录失败");
      }
    } catch {
      showToast("error", "删除解析记录网络异常");
    }
  };

  const handleCreateRedirect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeQuickZone?.remote_id || !redirTargetUrl.trim()) return;
    setRedirSaving(true);
    try {
      const res = await apiFetch("/api/cf/redirects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: activeQuickZone.account_id,
          zone_id: activeQuickZone.remote_id,
          source_host: redirSourceHost.trim() || activeQuickZone.full_domain,
          source_path: redirSourcePath.trim(),
          target_url: redirTargetUrl.trim(),
          status_code: redirStatusCode,
          preserve_query_string: redirPreserveQuery,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast("success", `已添加 ${redirStatusCode} 重定向规则`);
        setRedirTargetUrl("");
        setRedirSourcePath("");
        if (Array.isArray(data.items)) setRedirectRules(data.items);
        else void loadRedirectRules(activeQuickZone);
      } else {
        showToast("error", data.message || "添加重定向规则失败");
      }
    } catch {
      showToast("error", "添加重定向规则网络异常");
    } finally {
      setRedirSaving(false);
    }
  };

  const handleToggleRedirect = async (rule: RedirectRuleItem) => {
    if (!activeQuickZone?.remote_id) return;
    try {
      const res = await apiFetch("/api/cf/redirects", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: activeQuickZone.account_id,
          zone_id: activeQuickZone.remote_id,
          rule_id: rule.id,
          enabled: !rule.enabled,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.items)) setRedirectRules(data.items);
        showToast("success", !rule.enabled ? "重定向规则已启用" : "重定向规则已停用");
      } else {
        showToast("error", data.message || "更新重定向状态失败");
      }
    } catch {
      showToast("error", "更新重定向状态网络异常");
    }
  };

  const handleDeleteRedirect = async (rule: RedirectRuleItem) => {
    if (!activeQuickZone?.remote_id) return;
    if (!confirm(`确定删除重定向规则「${rule.description || rule.target_url}」吗？`)) return;
    try {
      const res = await apiFetch(
        `/api/cf/redirects?account_id=${activeQuickZone.account_id}&zone_id=${encodeURIComponent(activeQuickZone.remote_id)}&rule_id=${encodeURIComponent(rule.id)}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        if (Array.isArray(data.items)) setRedirectRules(data.items);
        else setRedirectRules((prev) => prev.filter((x) => x.id !== rule.id));
        showToast("success", "已删除重定向规则");
      } else {
        showToast("error", data.message || "删除重定向规则失败");
      }
    } catch {
      showToast("error", "删除重定向规则网络异常");
    }
  };

  const handleUpsertSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upsertZone.trim() || !upsertIp.trim()) return;
    setUpsertSubmitting(true);
    setUpsertResult(null);
    try {
      const res = await apiFetch("/api/cf/dns/upsert-a", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: singleAccountId ? Number(singleAccountId) : undefined,
          zone: upsertZone.trim(),
          record_name: upsertRecordName.trim() || "@",
          type: upsertType,
          ip: upsertIp.trim(),
          ttl: Number(upsertTtl) || 300,
          proxied: upsertProxied,
        }),
      });
      const data = await res.json();
      setUpsertResult(data);
      if (res.ok && data.success) {
        showToast("success", `已${data.action === "updated" ? "更新" : "创建"} ${data.name} -> ${data.ip}`);
        if (activeQuickZone && activeQuickZone.full_domain.toLowerCase() === String(data.zone_name || "").toLowerCase()) {
          void loadQuickRecords(activeQuickZone);
        }
      } else {
        showToast("error", data.message || "联动同步失败");
      }
    } catch {
      showToast("error", "联动同步网络异常");
    } finally {
      setUpsertSubmitting(false);
    }
  };

  // 过滤 + 排序 Workers 分组
  const filteredWorkerGroups = useMemo(() => {
    return workerGroups
      .map((g) => {
        const domainMap = new Map<string, string[]>();
        for (const d of g.custom_domains || []) {
          const list = domainMap.get(d.service) || [];
          list.push(d.hostname);
          domainMap.set(d.service, list);
        }
        let list = g.items.filter((w) => {
          if (!normalizedQuery) return true;
          const bound = (domainMap.get(w.id) || []).join(" ").toLowerCase();
          return (
            w.id.toLowerCase().includes(normalizedQuery) ||
            g.alias.toLowerCase().includes(normalizedQuery) ||
            bound.includes(normalizedQuery)
          );
        });
        list = [...list].sort((a, b) => {
          if (cfSort === "name-asc") return a.id.localeCompare(b.id);
          if (cfSort === "name-desc") return b.id.localeCompare(a.id);
          if (cfSort === "created-desc") return (b.created_on || "").localeCompare(a.created_on || "");
          if (cfSort === "created-asc") return (a.created_on || "").localeCompare(b.created_on || "");
          return (b.modified_on || "").localeCompare(a.modified_on || "");
        });
        return { ...g, items: list, domainMap };
      })
      .filter((g) => !normalizedQuery || g.items.length > 0 || g.alias.toLowerCase().includes(normalizedQuery));
  }, [workerGroups, normalizedQuery, cfSort]);

  const filteredCustomDomains = useMemo(
    () =>
      normalizedQuery
        ? customDomains.filter(
            (d) =>
              d.hostname.toLowerCase().includes(normalizedQuery) ||
              d.service.toLowerCase().includes(normalizedQuery) ||
              (d.account_alias || "").toLowerCase().includes(normalizedQuery)
          )
        : customDomains,
    [customDomains, normalizedQuery]
  );

  const filteredQuickRecords = useMemo(
    () =>
      normalizedQuery
        ? quickRecords.filter(
            (r) =>
              r.name.toLowerCase().includes(normalizedQuery) ||
              r.content.toLowerCase().includes(normalizedQuery) ||
              r.type.toLowerCase().includes(normalizedQuery)
          )
        : quickRecords,
    [quickRecords, normalizedQuery]
  );

  const writeAccountZones = useMemo(
    () => cfZones.filter((z) => String(z.account_id) === writeAccountId && z.remote_id),
    [cfZones, writeAccountId]
  );

  const allWorkersFlat = useMemo(
    () =>
      filteredWorkerGroups.flatMap((g) =>
        g.items.map((w) => ({
          key: `${g.account_id}:${w.id}`,
          group: g,
          worker: w,
          domains: g.domainMap.get(w.id) || [],
        }))
      ),
    [filteredWorkerGroups]
  );

  const selectedWorkerEntry = useMemo(
    () => allWorkersFlat.find((x) => x.key === selectedWorkerKey) || allWorkersFlat[0] || null,
    [allWorkersFlat, selectedWorkerKey]
  );

  if (cfAccounts.length === 0) {
    return (
      <div className="text-center py-16 border border-dashed border-border-base rounded bg-surface space-y-3">
        <p className="text-sm font-semibold text-content-secondary">尚未绑定 Cloudflare 账号</p>
        <p className="text-xs text-content-muted max-w-md mx-auto">
          请先前往「账号管理」绑定 Cloudflare API Token 或 Global API Key。
        </p>
        <button
          type="button"
          onClick={onGoAccounts}
          className="h-10 px-4 rounded text-sm font-semibold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center gap-1.5"
        >
          前往账号管理
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ─────────────── 子视图 1：Workers 脚本管理（支持全部账号分组） ─────────────── */}
      {subView === "workers" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-content-muted">
              覆盖 {filteredWorkerGroups.length} 个账号 · 共 {allWorkersFlat.length} 个 Worker 脚本
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {singleAccountId && (
                <button
                  type="button"
                  onClick={() => void handleVerifyAccount(Number(singleAccountId))}
                  disabled={verifying}
                  className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <ShieldCheck className="w-3.5 h-3.5" /> 诊断连通性
                </button>
              )}
              <button
                type="button"
                onClick={() => void loadWorkers()}
                disabled={workersLoading}
                className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${workersLoading ? "animate-spin" : ""}`} /> 刷新脚本
              </button>
              <button
                type="button"
                onClick={openNewWorkerEditor}
                className="h-8 px-3 rounded text-xs font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" /> 新建 / 部署 Worker
              </button>
            </div>
          </div>

          {workersError ? (
            <div className="p-4 rounded border border-rose-200 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
              {workersError}
            </div>
          ) : workersLoading && workerGroups.length === 0 ? (
            <div className="flex justify-center py-12 text-content-muted">
              <RefreshCw className="w-6 h-6 animate-spin text-primary" />
            </div>
          ) : styleMode === "design" ? (
            /* 设计风：对象目录 + 右侧检查器 */
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
              <div className="lg:col-span-7 space-y-3">
                {filteredWorkerGroups.map((group) => {
                  const collapsed = collapsedWorkerGroups.has(group.account_id);
                  return (
                    <section key={group.account_id} className="bg-surface border border-border-base rounded overflow-hidden">
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedWorkerGroups((prev) => {
                            const next = new Set(prev);
                            if (next.has(group.account_id)) next.delete(group.account_id);
                            else next.add(group.account_id);
                            return next;
                          })
                        }
                        className="w-full px-4 py-3 flex items-center justify-between gap-2 bg-elevated/60 hover:bg-hovered text-left border-b border-border-base"
                      >
                        <div className="min-w-0 flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-semibold text-content-primary truncate">{group.alias}</span>
                          <span className="text-xs text-content-muted tabular-nums">{group.items.length} 个脚本</span>
                          {group.subdomain && (
                            <span className="text-[11px] font-mono text-content-muted truncate">*.{group.subdomain}.workers.dev</span>
                          )}
                        </div>
                        <span className="text-xs text-content-muted shrink-0">{collapsed ? "展开" : "收起"}</span>
                      </button>
                      {!collapsed && (
                        group.error ? (
                          <p className="p-4 text-xs text-rose-600 dark:text-rose-400">{group.error}</p>
                        ) : group.items.length === 0 ? (
                          <p className="p-4 text-xs text-content-muted">该账号下暂无 Worker 脚本。</p>
                        ) : (
                          <div className="divide-y divide-border-soft">
                            {group.items.map((w) => {
                              const k = `${group.account_id}:${w.id}`;
                              const bound = group.domainMap.get(w.id) || [];
                              const hasCron = Array.isArray(w.handlers) && w.handlers.includes("scheduled");
                              return (
                                <button
                                  key={k}
                                  type="button"
                                  onClick={() => setSelectedWorkerKey(k)}
                                  className={`w-full text-left px-4 py-3 flex items-center justify-between gap-3 transition-colors ${
                                    selectedWorkerEntry?.key === k ? "bg-primary-soft" : "hover:bg-hovered"
                                  }`}
                                >
                                  <div className="min-w-0 space-y-0.5">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="font-mono text-sm font-semibold text-content-primary">{w.id}</span>
                                      {hasCron && (
                                        <span className="text-xs px-2 py-0.5 rounded-full border border-border-base bg-elevated text-content-secondary">Cron</span>
                                      )}
                                      {bound.slice(0, 2).map((h) => (
                                        <span key={h} className="text-xs px-2 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-mono">
                                          {h}
                                        </span>
                                      ))}
                                      {bound.length > 2 && <span className="text-xs text-content-muted">+{bound.length - 2}</span>}
                                    </div>
                                    <div className="text-xs text-content-muted font-mono">
                                      修改于 {w.modified_on ? w.modified_on.slice(0, 19).replace("T", " ") : "—"}
                                    </div>
                                  </div>
                                  <span className="text-xs text-content-muted shrink-0">查看</span>
                                </button>
                              );
                            })}
                          </div>
                        )
                      )}
                    </section>
                  );
                })}
              </div>
              <aside className="lg:col-span-5 bg-surface border border-border-base rounded p-4 sm:p-5 flex flex-col justify-between gap-4">
                {selectedWorkerEntry ? (
                  <>
                    <div className="space-y-3">
                      <span className="text-xs font-semibold text-content-muted uppercase block">Worker 检查器</span>
                      <h4 className="font-mono text-base font-bold text-content-primary break-all">{selectedWorkerEntry.worker.id}</h4>
                      <p className="text-xs text-content-muted">{selectedWorkerEntry.group.alias}</p>
                      <dl className="space-y-2 text-xs border-t border-border-soft pt-3">
                        <div className="flex items-baseline gap-2">
                          <dt className="text-content-muted w-20 shrink-0">预览地址</dt>
                          <dd className="font-mono text-content-secondary break-all">
                            {selectedWorkerEntry.group.subdomain
                              ? `https://${selectedWorkerEntry.worker.id}.${selectedWorkerEntry.group.subdomain}.workers.dev`
                              : "—"}
                          </dd>
                        </div>
                        <div className="flex items-baseline gap-2">
                          <dt className="text-content-muted w-20 shrink-0">自定义域名</dt>
                          <dd className="font-mono text-content-secondary break-all">
                            {selectedWorkerEntry.domains.length > 0 ? selectedWorkerEntry.domains.join(" · ") : "未绑定"}
                          </dd>
                        </div>
                        <div className="flex items-baseline gap-2">
                          <dt className="text-content-muted w-20 shrink-0">创建时间</dt>
                          <dd className="font-mono text-content-secondary">
                            {selectedWorkerEntry.worker.created_on ? selectedWorkerEntry.worker.created_on.slice(0, 19).replace("T", " ") : "—"}
                          </dd>
                        </div>
                        <div className="flex items-baseline gap-2">
                          <dt className="text-content-muted w-20 shrink-0">最后修改</dt>
                          <dd className="font-mono text-content-secondary">
                            {selectedWorkerEntry.worker.modified_on ? selectedWorkerEntry.worker.modified_on.slice(0, 19).replace("T", " ") : "—"}
                          </dd>
                        </div>
                      </dl>
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-3 border-t border-border-soft">
                      <button
                        type="button"
                        onClick={() =>
                          void openEditWorker(
                            selectedWorkerEntry.group.account_id,
                            selectedWorkerEntry.group.cf_account_id,
                            selectedWorkerEntry.worker.id
                          )
                        }
                        className="h-10 px-3 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center justify-center gap-1.5"
                      >
                        <Code2 className="w-4 h-4" /> 编辑源码
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleDeleteWorker(
                            selectedWorkerEntry.group.account_id,
                            selectedWorkerEntry.group.cf_account_id,
                            selectedWorkerEntry.worker.id
                          )
                        }
                        className="h-10 px-3 rounded text-sm font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center justify-center gap-1.5"
                      >
                        <Trash2 className="w-4 h-4" /> 删除脚本
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-content-muted">从左侧选择一个 Worker 脚本查看详情。</p>
                )}
              </aside>
            </div>
          ) : (
            /* 数据风 / 卡片风：与 Zones 与解析一致的按账号分组结构 */
            <div className="space-y-4">
              {filteredWorkerGroups.map((group) => {
                const collapsed = collapsedWorkerGroups.has(group.account_id);
                return (
                  <section key={group.account_id} className="bg-surface border border-border-base rounded overflow-hidden">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedWorkerGroups((prev) => {
                          const next = new Set(prev);
                          if (next.has(group.account_id)) next.delete(group.account_id);
                          else next.add(group.account_id);
                          return next;
                        })
                      }
                      className="w-full px-4 py-3 flex items-center justify-between gap-2 hover:bg-hovered text-left border-b border-border-base"
                    >
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span className="text-sm font-semibold text-primary truncate">{group.alias}</span>
                        <span className="text-xs text-content-muted tabular-nums">{group.items.length} 个脚本</span>
                        {group.subdomain && (
                          <span className="text-xs font-mono text-content-muted truncate">*.{group.subdomain}.workers.dev</span>
                        )}
                      </div>
                      <span className="text-xs text-content-muted shrink-0">{collapsed ? "展开" : "收起"}</span>
                    </button>
                    {!collapsed && (
                      group.error ? (
                        <p className="p-4 text-xs text-rose-600 dark:text-rose-400">{group.error}</p>
                      ) : group.items.length === 0 ? (
                        <p className="p-4 text-xs text-content-muted">该账号下暂无 Worker 脚本。</p>
                      ) : styleMode === "cards" ? (
                        <div className="p-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                          {group.items.map((w) => {
                            const bound = group.domainMap.get(w.id) || [];
                            const hasCron = Array.isArray(w.handlers) && w.handlers.includes("scheduled");
                            return (
                              <div key={w.id} className="border border-border-base rounded p-3.5 bg-surface flex flex-col justify-between gap-3">
                                <div className="space-y-1.5 min-w-0">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-mono text-sm font-bold text-content-primary truncate">{w.id}</span>
                                    {hasCron && (
                                      <span className="text-xs px-2 py-0.5 rounded-full border border-border-base bg-elevated text-content-secondary shrink-0">Cron</span>
                                    )}
                                  </div>
                                  {bound.length > 0 && (
                                    <div className="flex flex-wrap gap-1">
                                      {bound.map((h) => (
                                        <span key={h} className="text-[11px] font-mono px-2 py-0.5 rounded bg-elevated border border-border-base text-content-secondary truncate max-w-full">
                                          {h}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  <div className="text-[11px] font-mono text-content-muted">
                                    修改：{w.modified_on ? w.modified_on.slice(0, 19).replace("T", " ") : "—"}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 pt-2 border-t border-border-soft">
                                  <button
                                    type="button"
                                    onClick={() => void openEditWorker(group.account_id, group.cf_account_id, w.id)}
                                    className="flex-1 h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center justify-center gap-1 whitespace-nowrap"
                                  >
                                    <Pencil className="w-3 h-3" /> 编辑源码
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteWorker(group.account_id, group.cf_account_id, w.id)}
                                    className="h-8 w-8 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center justify-center shrink-0"
                                    title={`删除 ${w.id}`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full table-fixed text-sm min-w-[820px]">
                            <colgroup>
                              <col className="w-[28%]" />
                              <col className="w-[26%]" />
                              <col className="w-[17%]" />
                              <col className="w-[17%]" />
                              <col className="w-[12%]" />
                            </colgroup>
                            <thead>
                              <tr className="bg-elevated text-left text-xs text-content-muted">
                                <th className="px-4 py-2.5 whitespace-nowrap">Worker 名称</th>
                                <th className="px-4 py-2.5 whitespace-nowrap">已绑自定义域</th>
                                <th className="px-4 py-2.5 whitespace-nowrap">创建时间</th>
                                <th className="px-4 py-2.5 whitespace-nowrap">最后修改</th>
                                <th className="px-4 py-2.5 text-right whitespace-nowrap">操作</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border-soft">
                              {group.items.map((w) => {
                                const bound = group.domainMap.get(w.id) || [];
                                const hasCron = Array.isArray(w.handlers) && w.handlers.includes("scheduled");
                                return (
                                  <tr key={w.id} className="hover:bg-hovered/60">
                                    <td className="px-4 py-3 font-mono font-semibold text-content-primary">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="truncate" title={w.id}>{w.id}</span>
                                        {hasCron && (
                                          <span className="text-[11px] px-2 py-0.5 rounded-full border border-border-base bg-elevated text-content-secondary font-sans shrink-0">Cron</span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="px-4 py-3 font-mono text-xs text-content-secondary truncate" title={bound.join(" · ")}>
                                      {bound.length > 0 ? bound.join(" · ") : <span className="text-content-muted">—</span>}
                                    </td>
                                    <td className="px-4 py-3 font-mono text-xs text-content-muted tabular-nums whitespace-nowrap">
                                      {w.created_on ? w.created_on.slice(0, 19).replace("T", " ") : "—"}
                                    </td>
                                    <td className="px-4 py-3 font-mono text-xs text-content-muted tabular-nums whitespace-nowrap">
                                      {w.modified_on ? w.modified_on.slice(0, 19).replace("T", " ") : "—"}
                                    </td>
                                    <td className="px-4 py-3 text-right whitespace-nowrap">
                                      <div className="inline-flex items-center justify-end gap-1.5">
                                        <button
                                          type="button"
                                          onClick={() => void openEditWorker(group.account_id, group.cf_account_id, w.id)}
                                          className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
                                        >
                                          <Pencil className="w-3 h-3" /> 编辑
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => void handleDeleteWorker(group.account_id, group.cf_account_id, w.id)}
                                          className="h-8 w-8 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center justify-center shrink-0"
                                          title={`删除 ${w.id}`}
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      </div>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ─────────────── 子视图 2：Workers 域名绑定（Custom Domains 主区 + 高级 Routes 折叠） ─────────────── */}
      {subView === "routes" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-content-muted">
              Workers 自定义域绑定（Custom Domains）共 {filteredCustomDomains.length} 条 · 点击 Worker 可直接编辑源码
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadCustomDomains()}
                disabled={customDomainsLoading}
                className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${customDomainsLoading ? "animate-spin" : ""}`} /> 刷新绑定
              </button>
              <button
                type="button"
                onClick={() => {
                  const defaultAcct = singleAccountId || String(cfAccounts[0]?.id || "");
                  setBindDomainAcctId(defaultAcct);
                  const firstZ = cfZones.find((z) => String(z.account_id) === defaultAcct && z.remote_id);
                  setBindDomainZoneId(firstZ?.remote_id || "");
                  setBindDomainHost(firstZ ? firstZ.full_domain : "");
                  const grp = workerGroups.find((g) => String(g.account_id) === defaultAcct);
                  setBindDomainService(grp?.items[0]?.id || "");
                  setBindDomainModalOpen(true);
                }}
                className="h-8 px-3 rounded text-xs font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" /> 绑定自定义域名
              </button>
            </div>
          </div>

          {customDomainsLoading && customDomains.length === 0 ? (
            <div className="flex justify-center py-12 text-content-muted">
              <RefreshCw className="w-6 h-6 animate-spin text-primary" />
            </div>
          ) : filteredCustomDomains.length === 0 ? (
            <div className="text-center py-12 border border-dashed border-border-base rounded bg-surface text-sm text-content-muted">
              当前账号范围内暂无 Workers 自定义域名绑定。
            </div>
          ) : styleMode === "cards" ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {filteredCustomDomains.map((item) => (
                <div key={item.id} className="bg-surface border border-border-base rounded p-4 flex flex-col justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="font-mono text-sm font-bold text-content-primary break-all">{item.hostname}</div>
                    <div className="text-xs text-content-muted">
                      账号：{item.account_alias || `#${item.account_id}`} · 根域：{item.zone_name || "—"}
                    </div>
                    <div className="text-xs font-mono text-primary">Worker: {item.service}</div>
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-border-soft">
                    <button
                      type="button"
                      onClick={() => void openEditWorker(item.account_id, item.cf_account_id || "", item.service)}
                      className="flex-1 h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center justify-center gap-1 whitespace-nowrap"
                    >
                      <Code2 className="w-3.5 h-3.5" /> 编辑 Worker
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteCustomDomain(item)}
                      className="h-8 px-2.5 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 whitespace-nowrap"
                    >
                      解绑
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="border border-border-base rounded overflow-x-auto bg-surface">
              <table className="w-full text-sm min-w-[680px]">
                <thead>
                  <tr className="bg-elevated text-left text-xs text-content-muted">
                    <th className="px-4 py-2.5">绑定域名 (Hostname)</th>
                    <th className="px-4 py-2.5">目标 Worker</th>
                    <th className="px-4 py-2.5">所属账号 / Zone</th>
                    <th className="px-4 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-soft">
                  {filteredCustomDomains.map((item) => (
                    <tr key={item.id} className="hover:bg-hovered/60">
                      <td className="px-4 py-3 font-mono font-semibold text-content-primary">{item.hostname}</td>
                      <td className="px-4 py-3 font-mono text-xs text-primary">
                        <button
                          type="button"
                          onClick={() => void openEditWorker(item.account_id, item.cf_account_id || "", item.service)}
                          className="hover:underline"
                        >
                          {item.service}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-xs text-content-muted">
                        {item.account_alias || `#${item.account_id}`} · <span className="font-mono">{item.zone_name}</span>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void openEditWorker(item.account_id, item.cf_account_id || "", item.service)}
                            className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base whitespace-nowrap"
                          >
                            编辑源码
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteCustomDomain(item)}
                            className="h-8 px-2.5 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 whitespace-nowrap"
                          >
                            解绑
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 次区：高级路径路由（按需展开，不干扰上方 Custom Domains） */}
          <details className="bg-surface border border-border-base rounded p-4" onToggle={(e) => {
            if ((e.currentTarget as HTMLDetailsElement).open && activeRouteZone) void loadRoutes();
          }}>
            <summary className="text-xs font-semibold text-content-secondary cursor-pointer select-none">
              高级：Zone 路径路由规则（Workers Routes，需 Token 具备 Zone → Workers Routes 权限或使用 Global API Key）
            </summary>
            <div className="mt-4 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={routeZoneNumericId}
                  onChange={(e) => setRouteZoneNumericId(e.target.value)}
                  aria-label="选择路由所属 Zone"
                  className="form-input px-3 h-10 rounded text-sm text-content-primary min-w-[14rem]"
                >
                  {visibleZones.map((z) => (
                    <option key={z.id} value={String(z.id)}>
                      {z.full_domain}（{z.account_alias || `#${z.account_id}`}）
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void loadRoutes()}
                  disabled={routesLoading || !activeRouteZone}
                  className="h-10 px-3 rounded text-sm font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base whitespace-nowrap"
                >
                  {routesLoading ? "读取中…" : "读取路径路由"}
                </button>
              </div>
              {routesError && (
                <div className="p-3 rounded border border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/40 text-xs text-amber-800 dark:text-amber-200">
                  {routesError}（提示：日常域名绑定建议直接使用上方「自定义域名绑定」；若确实需要路径级通配路由，请为该账号切换 Global API Key 或在 Token 中勾选 Zone → Workers Routes: Edit。）
                </div>
              )}
              {!routesError && routes.length > 0 && (
                <div className="divide-y divide-border-soft border border-border-base rounded">
                  {routes.map((r) => (
                    <div key={r.id} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-content-primary">{r.pattern} → {r.script || "（未绑定）"}</span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRoute(r.id)}
                        className="h-8 px-2.5 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 whitespace-nowrap"
                      >
                        解绑
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <form onSubmit={handleCreateRoute} className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                <input
                  type="text"
                  value={newRoutePattern}
                  onChange={(e) => setNewRoutePattern(e.target.value)}
                  placeholder="匹配模式如 api.example.com/*"
                  className="form-input px-3 h-10 rounded text-sm text-content-primary"
                />
                <input
                  type="text"
                  value={newRouteScript}
                  onChange={(e) => setNewRouteScript(e.target.value)}
                  placeholder="目标 Worker 脚本名"
                  className="form-input px-3 h-10 rounded text-sm text-content-primary"
                />
                <button
                  type="submit"
                  disabled={creatingRoute || !activeRouteZone || !newRoutePattern.trim() || !newRouteScript.trim()}
                  className="h-10 px-4 rounded text-sm font-semibold bg-elevated hover:bg-hovered text-content-primary border border-border-base whitespace-nowrap disabled:opacity-50"
                >
                  {creatingRoute ? "绑定中…" : "添加路径路由"}
                </button>
              </form>
            </div>
          </details>
        </div>
      )}

      {/* ─────────────── 子视图 3：GitHub 一键部署 Worker（含域名/路由/环境变量/格式） ─────────────── */}
      {subView === "github" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          <form onSubmit={handleGithubDeploy} className="lg:col-span-7 bg-surface border border-border-base rounded p-4 sm:p-6 space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-content-primary flex items-center gap-2">
                <GitBranch className="w-4 h-4 text-primary" /> 从 GitHub 仓库一键部署 Worker
              </h3>
              <p className="text-xs text-content-muted leading-relaxed">
                自动拉取 tarball 并解析 <code className="font-mono">wrangler.toml</code> / <code className="font-mono">wrangler.jsonc</code> 入口，支持在部署完成后一步完成自定义域名绑定与纯文本环境变量写入。
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {!singleAccountId && (
                <div className="sm:col-span-2 space-y-1.5">
                  <label className="block text-xs font-semibold text-content-secondary">部署目标 Cloudflare 账号</label>
                  <select
                    value={writeAccountId}
                    onChange={(e) => setWriteAccountId(e.target.value)}
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  >
                    {cfAccounts.map((acc) => (
                      <option key={acc.id} value={String(acc.id)}>{acc.alias}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="sm:col-span-2 space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">GitHub 仓库（owner/repo 或完整 URL）</label>
                <input
                  type="text"
                  required
                  value={ghRepoUrl}
                  onChange={(e) => setGhRepoUrl(e.target.value)}
                  placeholder="例如 shiranzby/my-worker"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">分支</label>
                <input
                  type="text"
                  value={ghBranch}
                  onChange={(e) => setGhBranch(e.target.value)}
                  placeholder="main"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">Worker 名称（留空取仓库名）</label>
                <input
                  type="text"
                  value={ghWorkerName}
                  onChange={(e) => setGhWorkerName(e.target.value)}
                  placeholder="my-edge-worker"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">入口文件覆盖（可选）</label>
                <input
                  type="text"
                  value={ghEntryOverride}
                  onChange={(e) => setGhEntryOverride(e.target.value)}
                  placeholder="例如 src/worker.js"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">GitHub Token（私有仓库必填）</label>
                <input
                  type="password"
                  value={ghToken}
                  onChange={(e) => setGhToken(e.target.value)}
                  autoComplete="new-password"
                  placeholder="ghp_...（仅当次请求使用）"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">模块格式</label>
                <select
                  value={ghFormat}
                  onChange={(e) => setGhFormat(e.target.value as "auto" | "esm" | "sw")}
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                >
                  <option value="auto">自动识别（export default → ESM）</option>
                  <option value="esm">ES Module</option>
                  <option value="sw">Service Worker</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">兼容性日期 (compatibility_date)</label>
                <input
                  type="text"
                  value={ghCompatDate}
                  onChange={(e) => setGhCompatDate(e.target.value)}
                  placeholder="2025-01-01"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
            </div>

            {/* 部署后自动绑定自定义域名 */}
            <div className="p-3.5 rounded border border-border-base bg-hovered space-y-3">
              <div className="text-xs font-semibold text-content-primary">部署后自动绑定自定义域名（可选）</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <select
                  value={ghCustomZoneId}
                  onChange={(e) => {
                    setGhCustomZoneId(e.target.value);
                    const z = writeAccountZones.find((x) => x.remote_id === e.target.value);
                    if (z && !ghCustomHost) setGhCustomHost(z.full_domain);
                  }}
                  aria-label="选择绑定自定义域所属 Zone"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                >
                  <option value="">不自动绑定自定义域</option>
                  {writeAccountZones.map((z) => (
                    <option key={z.id} value={String(z.remote_id)}>{z.full_domain}</option>
                  ))}
                </select>
                <input
                  type="text"
                  value={ghCustomHost}
                  onChange={(e) => setGhCustomHost(e.target.value)}
                  placeholder="完整域名如 app.example.com"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
            </div>

            {/* 可选：路径路由与纯文本环境变量 */}
            <details className="p-3.5 rounded border border-border-base bg-hovered">
              <summary className="text-xs font-semibold text-content-secondary cursor-pointer select-none">
                更多选项：纯文本环境变量 (Vars) 与高级路径路由
              </summary>
              <div className="mt-3 space-y-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-content-secondary">纯文本环境变量（每行一条 KEY=VALUE）</label>
                  <textarea
                    rows={3}
                    value={ghVarsText}
                    onChange={(e) => setGhVarsText(e.target.value)}
                    placeholder={"SITE_TITLE=My Worker\nMODE=production"}
                    className="form-input w-full px-3 py-2 rounded text-sm text-content-primary font-mono resize-y"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <select
                    value={ghRouteZoneId}
                    onChange={(e) => setGhRouteZoneId(e.target.value)}
                    aria-label="选择绑定路径路由所属 Zone"
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  >
                    <option value="">不绑定路径路由</option>
                    {writeAccountZones.map((z) => (
                      <option key={z.id} value={String(z.remote_id)}>{z.full_domain}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={ghRoutePattern}
                    onChange={(e) => setGhRoutePattern(e.target.value)}
                    placeholder="路径模式如 api.example.com/*"
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  />
                </div>
              </div>
            </details>

            <button
              type="submit"
              disabled={ghDeploying || !ghRepoUrl.trim()}
              className="h-10 px-5 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center gap-2 disabled:opacity-50"
            >
              {ghDeploying ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Rocket className="w-4 h-4" />}
              {ghDeploying ? "拉取并部署中…" : "开始拉取并部署"}
            </button>
          </form>

          <aside className="lg:col-span-5 bg-surface border border-border-base rounded p-4 sm:p-6 flex flex-col justify-between gap-4">
            <div className="space-y-3">
              <span className="text-xs font-semibold text-content-muted uppercase block">部署过程与结果</span>
              {ghResult ? (
                ghResult.error ? (
                  <div className="p-3 rounded border border-rose-200 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300 break-words">
                    {ghResult.error}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="p-3 rounded border border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/40 text-xs text-emerald-700 dark:text-emerald-300 space-y-1">
                      <div className="font-bold">部署成功：{ghResult.id} ({ghResult.format})</div>
                      <div className="font-mono">入口：{ghResult.entry} · {ghResult.size} 字符</div>
                      {ghResult.bound_domain && <div className="font-mono">自定义域：https://{ghResult.bound_domain}</div>}
                      {ghResult.bound_route && <div className="font-mono">路径路由：{ghResult.bound_route}</div>}
                    </div>
                    {Array.isArray(ghResult.steps) && (
                      <pre className="p-3 rounded border border-border-base bg-hovered font-mono text-[11px] text-content-secondary whitespace-pre-wrap">
                        {ghResult.steps.join("\n")}
                      </pre>
                    )}
                  </div>
                )
              ) : (
                <p className="text-xs text-content-muted leading-relaxed">
                  填写左侧仓库信息并提交后，将展示解析的入口路径、部署进度以及自定义域名绑定结果。
                </p>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* ─────────────── 子视图 4：快捷 DNS（左侧铺底+域名搜索 + 右侧解析与 301/302 重定向） ─────────────── */}
      {subView === "upsert" && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
            {/* 左侧：第一行内置搜索框 + 高度铺到底 */}
            <aside className="lg:col-span-3 bg-surface border border-border-base rounded overflow-hidden flex flex-col lg:h-[calc(100dvh-16rem)] lg:min-h-[560px]">
              <div className="p-2.5 bg-elevated border-b border-border-base flex-shrink-0">
                <div className="relative flex items-center h-10 rounded border border-border-base bg-surface px-2.5">
                  <Search className="w-3.5 h-3.5 text-content-muted shrink-0 mr-2" />
                  <input
                    type="text"
                    value={quickZoneQuery}
                    onChange={(e) => setQuickZoneQuery(e.target.value)}
                    placeholder={`搜索域名 (${visibleZones.length})…`}
                    aria-label="搜索快捷 DNS 域名"
                    className="h-full w-full bg-transparent text-sm text-content-primary placeholder:text-content-muted focus:outline-none"
                  />
                  {quickZoneQuery && (
                    <button
                      type="button"
                      onClick={() => setQuickZoneQuery("")}
                      aria-label="清除域名搜索"
                      className="text-content-muted hover:text-content-primary ml-1"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              {filteredQuickZones.length === 0 ? (
                <p className="p-4 text-xs text-content-muted flex-1">
                  {visibleZones.length === 0 ? "当前筛选下暂无 Cloudflare Zone。" : `没有匹配「${quickZoneQuery.trim()}」的域名。`}
                </p>
              ) : (
                <div className="flex-1 overflow-y-auto divide-y divide-border-soft max-h-[360px] lg:max-h-none">
                  {filteredQuickZones.map((z) => {
                    const active = String(z.id) === quickZoneNumericId;
                    return (
                      <button
                        key={z.id}
                        type="button"
                        onClick={() => {
                          setQuickZoneNumericId(String(z.id));
                          setEditingRecId(null);
                          setUpsertZone(z.full_domain);
                          setRedirSourceHost(z.full_domain);
                        }}
                        className={`w-full text-left px-3.5 py-2.5 transition-colors ${
                          active ? "bg-primary-soft text-primary font-semibold" : "hover:bg-hovered text-content-primary"
                        }`}
                      >
                        <div className="font-mono text-xs truncate">{z.full_domain}</div>
                        <div className="text-[11px] text-content-muted truncate">{z.account_alias || `#${z.account_id}`}</div>
                      </button>
                    );
                  })}
                </div>
              )}
            </aside>

            {/* 右侧：当前域名的解析记录工作台（添加 + 列表 + 橙/灰云一键切换 + 行内改删） */}
            <div className="lg:col-span-9 space-y-4 min-w-0">
              {activeQuickZone ? (
                <>
                  {/* 快速新增解析条 */}
                  <form onSubmit={handleQuickAddRecord} className="bg-surface border border-border-base rounded p-3.5 sm:p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-mono text-sm font-bold text-content-primary">{activeQuickZone.full_domain}</span>
                        <span className="ml-2 text-xs text-content-muted">共 {filteredQuickRecords.length} 条记录</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void loadQuickRecords(activeQuickZone)}
                        disabled={quickRecordsLoading}
                        className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${quickRecordsLoading ? "animate-spin" : ""}`} /> 刷新记录
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                      <select
                        value={quickAddType}
                        onChange={(e) => setQuickAddType(e.target.value)}
                        aria-label="新增记录类型"
                        className="sm:col-span-2 form-input px-2.5 h-10 rounded text-sm text-content-primary"
                      >
                        {["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"].map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={quickAddName}
                        onChange={(e) => setQuickAddName(e.target.value)}
                        placeholder="主机记录（@ 或前缀）"
                        className="sm:col-span-3 form-input px-3 h-10 rounded text-sm text-content-primary"
                      />
                      <input
                        type="text"
                        required
                        value={quickAddContent}
                        onChange={(e) => setQuickAddContent(e.target.value)}
                        placeholder="记录值（IP / 目标域名 / TXT）"
                        className="sm:col-span-4 form-input px-3 h-10 rounded text-sm text-content-primary"
                      />
                      {["A", "AAAA", "CNAME"].includes(quickAddType) ? (
                        <button
                          type="button"
                          onClick={() => setQuickAddProxied((v) => !v)}
                          className={`sm:col-span-1 h-10 px-2 rounded text-xs font-semibold border inline-flex items-center justify-center gap-1 whitespace-nowrap ${
                            quickAddProxied
                              ? "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800"
                              : "bg-elevated text-content-muted border-border-base"
                          }`}
                          title="点击切换小橙云 / 灰云"
                        >
                          {quickAddProxied ? <Cloud className="w-3.5 h-3.5" /> : <CloudOff className="w-3.5 h-3.5" />}
                          {quickAddProxied ? "橙云" : "灰云"}
                        </button>
                      ) : (
                        <input
                          type="number"
                          value={quickAddTtl}
                          onChange={(e) => setQuickAddTtl(e.target.value)}
                          placeholder="TTL"
                          className="sm:col-span-1 form-input px-2 h-10 rounded text-sm text-content-primary"
                        />
                      )}
                      <button
                        type="submit"
                        disabled={quickSaving || !quickAddContent.trim()}
                        className="sm:col-span-2 h-10 px-3 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center justify-center gap-1 whitespace-nowrap disabled:opacity-50"
                      >
                        <Plus className="w-4 h-4" /> 添加
                      </button>
                    </div>
                  </form>

                  {/* 解析记录清单 */}
                  {quickRecordsError ? (
                    <div className="p-4 rounded border border-rose-200 bg-rose-50 dark:border-rose-900/60 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
                      {quickRecordsError}
                    </div>
                  ) : quickRecordsLoading && quickRecords.length === 0 ? (
                    <div className="flex justify-center py-10 text-content-muted">
                      <RefreshCw className="w-5 h-5 animate-spin text-primary" />
                    </div>
                  ) : filteredQuickRecords.length === 0 ? (
                    <div className="text-center py-10 border border-dashed border-border-base rounded bg-surface text-xs text-content-muted">
                      该域名下暂无匹配的 DNS 解析记录。
                    </div>
                  ) : (
                    <div className="border border-border-base rounded overflow-x-auto bg-surface">
                      <table className="w-full text-sm min-w-[680px]">
                        <thead>
                          <tr className="bg-elevated text-left text-xs text-content-muted">
                            <th className="px-3 py-2.5 w-16">类型</th>
                            <th className="px-3 py-2.5">主机记录</th>
                            <th className="px-3 py-2.5">记录值</th>
                            <th className="px-3 py-2.5 w-24 text-center">代理状态</th>
                            <th className="px-3 py-2.5 w-20 text-center">TTL</th>
                            <th className="px-3 py-2.5 w-28 text-right">操作</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-soft">
                          {filteredQuickRecords.map((rec) => {
                            const isEditing = editingRecId === String(rec.id);
                            const supportsProxy = ["A", "AAAA", "CNAME"].includes(isEditing ? editRecType : rec.type);
                            if (isEditing) {
                              return (
                                <tr key={String(rec.id)} className="bg-elevated/60">
                                  <td className="px-2 py-2">
                                    <select
                                      value={editRecType}
                                      onChange={(e) => setEditRecType(e.target.value)}
                                      className="form-input px-2 h-8 rounded text-xs text-content-primary w-20"
                                    >
                                      {["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA"].map((t) => (
                                        <option key={t} value={t}>{t}</option>
                                      ))}
                                    </select>
                                  </td>
                                  <td className="px-2 py-2">
                                    <input
                                      type="text"
                                      value={editRecName}
                                      onChange={(e) => setEditRecName(e.target.value)}
                                      className="form-input px-2 h-8 rounded text-xs text-content-primary w-full"
                                    />
                                  </td>
                                  <td className="px-2 py-2">
                                    <input
                                      type="text"
                                      value={editRecContent}
                                      onChange={(e) => setEditRecContent(e.target.value)}
                                      className="form-input px-2 h-8 rounded text-xs text-content-primary w-full"
                                    />
                                  </td>
                                  <td className="px-2 py-2 text-center">
                                    {supportsProxy ? (
                                      <button
                                        type="button"
                                        onClick={() => setEditRecProxied((v) => !v)}
                                        className={`h-8 px-2 rounded text-xs font-semibold border whitespace-nowrap ${
                                          editRecProxied
                                            ? "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300"
                                            : "bg-surface text-content-muted border-border-base"
                                        }`}
                                      >
                                        {editRecProxied ? "橙云" : "灰云"}
                                      </button>
                                    ) : "—"}
                                  </td>
                                  <td className="px-2 py-2 text-center">
                                    <input
                                      type="number"
                                      value={editRecTtl}
                                      onChange={(e) => setEditRecTtl(e.target.value)}
                                      disabled={supportsProxy && editRecProxied}
                                      className="form-input px-2 h-8 rounded text-xs text-content-primary w-16"
                                    />
                                  </td>
                                  <td className="px-2 py-2 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() => void handleSaveEditRecord()}
                                        disabled={quickSaving}
                                        className="h-8 px-2 rounded text-xs font-bold bg-primary text-primary-fg inline-flex items-center gap-1"
                                      >
                                        <Save className="w-3 h-3" /> 保存
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingRecId(null)}
                                        className="h-8 px-2 rounded text-xs bg-surface border border-border-base text-content-muted"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            }
                            return (
                              <tr key={String(rec.id)} className="hover:bg-hovered/60">
                                <td className="px-3 py-2.5">
                                  <span className="text-xs font-mono font-semibold px-2 py-0.5 rounded bg-elevated border border-border-base text-content-secondary">
                                    {rec.type}
                                  </span>
                                </td>
                                <td className="px-3 py-2.5 font-mono text-xs text-content-primary break-all">{rec.name}</td>
                                <td className="px-3 py-2.5 font-mono text-xs text-content-secondary break-all max-w-[260px]">{rec.content}</td>
                                <td className="px-3 py-2.5 text-center whitespace-nowrap">
                                  {supportsProxy ? (
                                    <button
                                      type="button"
                                      onClick={() => void handleToggleProxied(rec)}
                                      title="点击一键切换橙云代理 / 灰云直连"
                                      className={`inline-flex items-center gap-1 text-xs px-2.5 py-0.5 rounded-full font-semibold border whitespace-nowrap transition-colors ${
                                        rec.proxied
                                          ? "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800"
                                          : "bg-elevated text-content-muted border-border-base hover:text-content-primary"
                                      }`}
                                    >
                                      {rec.proxied ? <Cloud className="w-3 h-3" /> : <CloudOff className="w-3 h-3" />}
                                      {rec.proxied ? "橙云" : "灰云"}
                                    </button>
                                  ) : (
                                    <span className="text-xs text-content-muted">—</span>
                                  )}
                                </td>
                                <td className="px-3 py-2.5 text-center font-mono text-xs text-content-muted whitespace-nowrap">
                                  {rec.ttl === 1 ? "自动" : rec.ttl}
                                </td>
                                <td className="px-3 py-2.5 text-right whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingRecId(String(rec.id));
                                        setEditRecType(rec.type);
                                        setEditRecName(rec.name);
                                        setEditRecContent(rec.content);
                                        setEditRecTtl(String(rec.ttl || 1));
                                        setEditRecProxied(Boolean(rec.proxied));
                                      }}
                                      className="h-8 px-2 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base"
                                      title="修改记录"
                                    >
                                      <Pencil className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleDeleteQuickRecord(rec)}
                                      className="h-8 px-2 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                                      title="删除记录"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* ── 301 / 302 域名重定向规则（Cloudflare Single Redirects）── */}
                  <section className="bg-surface border border-border-base rounded p-3.5 sm:p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="text-sm font-bold text-content-primary flex items-center gap-1.5">
                          <ArrowRight className="w-4 h-4 text-primary" />
                          <span>301 / 302 重定向规则</span>
                          <span className="text-xs font-normal text-content-muted">({redirectRules.length} 条)</span>
                        </h4>
                        <p className="text-[11px] text-content-muted mt-0.5">
                          Cloudflare Single Redirects（免费版每域名最多 10 条；源主机名需解析且开启橙云代理才会触发跳转）
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void loadRedirectRules(activeQuickZone)}
                        disabled={redirectsLoading}
                        className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${redirectsLoading ? "animate-spin" : ""}`} /> 刷新规则
                      </button>
                    </div>

                    <form onSubmit={handleCreateRedirect} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                      <input
                        type="text"
                        required
                        value={redirSourceHost}
                        onChange={(e) => setRedirSourceHost(e.target.value)}
                        placeholder={`源域名如 ${activeQuickZone.full_domain}`}
                        aria-label="重定向源域名"
                        className="sm:col-span-3 form-input px-3 h-10 rounded text-sm text-content-primary"
                      />
                      <input
                        type="text"
                        value={redirSourcePath}
                        onChange={(e) => setRedirSourcePath(e.target.value)}
                        placeholder="路径（留空全站，如 /go/*）"
                        aria-label="重定向源路径"
                        className="sm:col-span-2 form-input px-3 h-10 rounded text-sm text-content-primary"
                      />
                      <select
                        value={String(redirStatusCode)}
                        onChange={(e) => setRedirStatusCode(e.target.value === "302" ? 302 : 301)}
                        aria-label="重定向状态码"
                        className="sm:col-span-2 form-input px-2.5 h-10 rounded text-sm text-content-primary"
                      >
                        <option value="301">301 永久</option>
                        <option value="302">302 临时</option>
                      </select>
                      <input
                        type="url"
                        required
                        value={redirTargetUrl}
                        onChange={(e) => setRedirTargetUrl(e.target.value)}
                        placeholder="目标 URL 如 https://example.com"
                        aria-label="重定向目标 URL"
                        className="sm:col-span-3 form-input px-3 h-10 rounded text-sm text-content-primary"
                      />
                      <button
                        type="submit"
                        disabled={redirSaving || !redirTargetUrl.trim()}
                        className="sm:col-span-2 h-10 px-3 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center justify-center gap-1 whitespace-nowrap disabled:opacity-50"
                      >
                        <Plus className="w-4 h-4" /> {redirSaving ? "保存中…" : "添加跳转"}
                      </button>
                      <label className="sm:col-span-12 inline-flex items-center gap-1.5 text-xs text-content-muted cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={redirPreserveQuery}
                          onChange={(e) => setRedirPreserveQuery(e.target.checked)}
                          className="w-3.5 h-3.5 rounded accent-primary"
                        />
                        保留原始查询参数（Query String）
                      </label>
                    </form>

                    {redirectsError ? (
                      <div className="p-3 rounded border border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/40 text-xs text-amber-800 dark:text-amber-200">
                        {redirectsError}（需 Token 包含 Zone → Single Redirect: Edit 权限，或使用 Global API Key）
                      </div>
                    ) : redirectsLoading && redirectRules.length === 0 ? (
                      <div className="flex justify-center py-4 text-content-muted">
                        <RefreshCw className="w-4 h-4 animate-spin text-primary" />
                      </div>
                    ) : redirectRules.length === 0 ? (
                      <p className="text-xs text-content-muted py-2">当前域名暂未配置 301 / 302 重定向规则。</p>
                    ) : (
                      <div className="border border-border-base rounded divide-y divide-border-soft">
                        {redirectRules.map((rule) => (
                          <div key={rule.id} className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className={`px-2 py-0.5 rounded-full font-semibold border whitespace-nowrap ${
                                  rule.status_code === 301
                                    ? "bg-primary-soft text-primary border-primary/40"
                                    : "bg-elevated text-content-secondary border-border-base"
                                }`}>
                                  {rule.status_code}
                                </span>
                                <span className="font-mono text-content-primary break-all">{rule.target_url}</span>
                                {!rule.enabled && (
                                  <span className="px-2 py-0.5 rounded-full bg-elevated text-content-muted border border-border-base">已停用</span>
                                )}
                              </div>
                              <div className="text-[11px] font-mono text-content-muted break-all">
                                {rule.expression}
                              </div>
                            </div>
                            <div className="inline-flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => void handleToggleRedirect(rule)}
                                className="h-8 px-2.5 rounded text-xs font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base whitespace-nowrap"
                              >
                                {rule.enabled ? "停用" : "启用"}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteRedirect(rule)}
                                className="h-8 w-8 rounded text-xs font-semibold text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center justify-center shrink-0"
                                title="删除重定向规则"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              ) : (
                <div className="text-center py-12 border border-dashed border-border-base rounded bg-surface text-xs text-content-muted">
                  请先在左侧选择一个 Cloudflare 域名，或先在「Zones 与解析」点击同步。
                </div>
              )}

              {/* 折叠保留：A/AAAA 快速覆盖（外部换 IP 联动 API 测试） */}
              <details className="bg-surface border border-border-base rounded p-4">
                <summary className="text-xs font-semibold text-content-secondary cursor-pointer select-none inline-flex items-center gap-1.5">
                  <Link2 className="w-3.5 h-3.5 text-primary" />
                  高级：按主机名快速覆盖 A/AAAA 记录（外部面板联动接口 POST /api/cf/dns/upsert-a）
                </summary>
                <form onSubmit={handleUpsertSubmit} className="mt-4 grid grid-cols-1 sm:grid-cols-6 gap-2.5 items-end">
                  <div className="sm:col-span-2 space-y-1">
                    <label className="block text-xs text-content-muted">根域名 (Zone)</label>
                    <input
                      type="text"
                      required
                      value={upsertZone}
                      onChange={(e) => setUpsertZone(e.target.value)}
                      placeholder="example.com"
                      className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                    />
                  </div>
                  <div className="sm:col-span-1 space-y-1">
                    <label className="block text-xs text-content-muted">主机名</label>
                    <input
                      type="text"
                      required
                      value={upsertRecordName}
                      onChange={(e) => setUpsertRecordName(e.target.value)}
                      placeholder="oregon"
                      className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                    />
                  </div>
                  <div className="sm:col-span-1 space-y-1">
                    <label className="block text-xs text-content-muted">类型</label>
                    <select
                      value={upsertType}
                      onChange={(e) => setUpsertType(e.target.value === "AAAA" ? "AAAA" : "A")}
                      className="form-input w-full px-2.5 h-10 rounded text-sm text-content-primary"
                    >
                      <option value="A">A</option>
                      <option value="AAAA">AAAA</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2 space-y-1">
                    <label className="block text-xs text-content-muted">目标 IP</label>
                    <input
                      type="text"
                      required
                      value={upsertIp}
                      onChange={(e) => setUpsertIp(e.target.value)}
                      placeholder="例如 34.4.111.40"
                      className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                    />
                  </div>
                  <div className="sm:col-span-3 flex items-center gap-3">
                    <input
                      type="number"
                      value={upsertTtl}
                      onChange={(e) => setUpsertTtl(e.target.value)}
                      className="form-input w-24 px-2.5 h-10 rounded text-sm text-content-primary"
                    />
                    <label className="inline-flex items-center gap-1.5 text-xs text-content-secondary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={upsertProxied}
                        onChange={(e) => setUpsertProxied(e.target.checked)}
                        className="w-4 h-4 rounded accent-primary"
                      />
                      开启橙云代理
                    </label>
                  </div>
                  <div className="sm:col-span-3 flex justify-end">
                    <button
                      type="submit"
                      disabled={upsertSubmitting}
                      className="h-10 px-4 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg whitespace-nowrap disabled:opacity-50"
                    >
                      {upsertSubmitting ? "同步中…" : "覆盖写入记录"}
                    </button>
                  </div>
                </form>
                {upsertResult && (
                  <pre className="mt-3 p-3 rounded border border-border-base bg-hovered font-mono text-[11px] text-content-secondary overflow-x-auto whitespace-pre-wrap">
                    {JSON.stringify(upsertResult, null, 2)}
                  </pre>
                )}
              </details>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── 凭证诊断弹窗 ─────────────── */}
      {verifyInfo && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-[2px]">
          <div className="bg-surface border border-border-base w-full max-w-lg max-h-[85dvh] rounded overflow-hidden flex flex-col shadow-sm">
            <div className="bg-elevated px-4 sm:px-6 py-4 flex items-center justify-between border-b border-border-base">
              <h3 className="text-base font-bold text-content-primary">Cloudflare 凭证诊断</h3>
              <button type="button" onClick={() => setVerifyInfo(null)} aria-label="关闭诊断" className="p-1.5 rounded hover:bg-hovered text-content-muted">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 sm:p-6 overflow-y-auto flex-1">
              <pre className="p-3 rounded border border-border-base bg-hovered font-mono text-xs text-content-secondary whitespace-pre-wrap break-all">
                {JSON.stringify(verifyInfo, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── Worker 源码在线编辑器弹窗 ─────────────── */}
      {editorOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-[2px]">
          <div className="bg-surface border border-border-base w-full max-w-3xl max-h-[92dvh] rounded overflow-hidden flex flex-col shadow-sm">
            <div className="bg-elevated px-4 sm:px-6 py-4 flex items-center justify-between border-b border-border-base flex-shrink-0">
              <h3 className="text-base font-bold text-content-primary">
                {editorName ? `编辑 Worker · ${editorName}` : "新建 Worker 脚本"}
              </h3>
              <button type="button" onClick={() => setEditorOpen(false)} aria-label="关闭编辑器" className="p-1.5 rounded hover:bg-hovered text-content-muted">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form id="cf-worker-editor-form" onSubmit={handleDeployEditor} className="p-4 sm:p-6 space-y-4 overflow-y-auto flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-content-secondary">目标账号</label>
                  <select
                    value={String(editorAccountId)}
                    onChange={(e) => {
                      const nextId = Number(e.target.value);
                      setEditorAccountId(nextId);
                      const grp = workerGroups.find((g) => g.account_id === nextId);
                      setEditorCfAccountId(grp?.cf_account_id || "");
                    }}
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  >
                    {cfAccounts.map((acc) => (
                      <option key={acc.id} value={String(acc.id)}>{acc.alias}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-content-secondary">Worker 名称</label>
                  <input
                    type="text"
                    required
                    value={editorName}
                    onChange={(e) => setEditorName(e.target.value)}
                    placeholder="例如 my-edge-proxy"
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-content-secondary">模块格式</label>
                  <select
                    value={editorFormat}
                    onChange={(e) => setEditorFormat(e.target.value as "auto" | "esm" | "sw")}
                    className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                  >
                    <option value="auto">自动识别（ESM）</option>
                    <option value="esm">ES Module</option>
                    <option value="sw">Service Worker</option>
                  </select>
                </div>
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">脚本源码</label>
                {editorLoadingCode ? (
                  <div className="flex justify-center py-12 border border-border-base rounded bg-hovered">
                    <RefreshCw className="w-5 h-5 animate-spin text-primary" />
                  </div>
                ) : (
                  <textarea
                    value={editorCode}
                    onChange={(e) => setEditorCode(e.target.value)}
                    rows={14}
                    spellCheck={false}
                    className="form-input w-full px-3 py-2.5 rounded text-sm text-content-primary font-mono resize-y"
                  />
                )}
              </div>
            </form>
            <div className="px-4 sm:px-6 py-4 border-t border-border-base bg-elevated grid grid-cols-2 gap-2 flex-shrink-0">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="h-10 rounded text-sm font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base"
              >
                取消
              </button>
              <button
                type="submit"
                form="cf-worker-editor-form"
                disabled={editorSaving || editorLoadingCode}
                className="h-10 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {editorSaving && <RefreshCw className="w-4 h-4 animate-spin" />}
                {editorSaving ? "部署中…" : "保存并部署到 Cloudflare"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─────────────── 绑定 Worker 自定义域弹窗 ─────────────── */}
      {bindDomainModalOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-[2px]">
          <div className="bg-surface border border-border-base w-full max-w-md rounded overflow-hidden flex flex-col shadow-sm">
            <div className="bg-elevated px-4 sm:px-6 py-4 flex items-center justify-between border-b border-border-base">
              <h3 className="text-base font-bold text-content-primary">绑定 Worker 自定义域名</h3>
              <button type="button" onClick={() => setBindDomainModalOpen(false)} aria-label="关闭绑定弹窗" className="p-1.5 rounded hover:bg-hovered text-content-muted">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form id="cf-bind-domain-form" onSubmit={handleBindCustomDomain} className="p-4 sm:p-6 space-y-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">Cloudflare 账号</label>
                <select
                  value={bindDomainAcctId}
                  onChange={(e) => {
                    setBindDomainAcctId(e.target.value);
                    const firstZ = cfZones.find((z) => String(z.account_id) === e.target.value && z.remote_id);
                    setBindDomainZoneId(firstZ?.remote_id || "");
                    setBindDomainHost(firstZ ? firstZ.full_domain : "");
                  }}
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                >
                  {cfAccounts.map((acc) => (
                    <option key={acc.id} value={String(acc.id)}>{acc.alias}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">所属根域 (Zone)</label>
                <select
                  required
                  value={bindDomainZoneId}
                  onChange={(e) => {
                    setBindDomainZoneId(e.target.value);
                    const z = cfZones.find((x) => x.remote_id === e.target.value);
                    if (z) setBindDomainHost(z.full_domain);
                  }}
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                >
                  <option value="">请选择 Zone…</option>
                  {cfZones
                    .filter((z) => String(z.account_id) === bindDomainAcctId && z.remote_id)
                    .map((z) => (
                      <option key={z.id} value={String(z.remote_id)}>{z.full_domain}</option>
                    ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">完整域名 (Hostname)</label>
                <input
                  type="text"
                  required
                  value={bindDomainHost}
                  onChange={(e) => setBindDomainHost(e.target.value)}
                  placeholder="例如 app.example.com"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-content-secondary">目标 Worker 脚本名</label>
                <input
                  type="text"
                  required
                  list="cf-bind-worker-list"
                  value={bindDomainService}
                  onChange={(e) => setBindDomainService(e.target.value)}
                  placeholder="例如 dnshe-panel"
                  className="form-input w-full px-3 h-10 rounded text-sm text-content-primary"
                />
                <datalist id="cf-bind-worker-list">
                  {(workerGroups.find((g) => String(g.account_id) === bindDomainAcctId)?.items || []).map((w) => (
                    <option key={w.id} value={w.id} />
                  ))}
                </datalist>
              </div>
            </form>
            <div className="px-4 sm:px-6 py-4 border-t border-border-base bg-elevated grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setBindDomainModalOpen(false)}
                className="h-10 rounded text-sm font-semibold bg-elevated hover:bg-hovered text-content-secondary border border-border-base"
              >
                取消
              </button>
              <button
                type="submit"
                form="cf-bind-domain-form"
                disabled={bindingDomain}
                className="h-10 rounded text-sm font-bold bg-primary hover:bg-primary-hover text-primary-fg inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {bindingDomain && <RefreshCw className="w-4 h-4 animate-spin" />}
                {bindingDomain ? "绑定中…" : "确认绑定"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
