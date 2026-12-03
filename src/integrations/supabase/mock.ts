import type { AuthChangeEvent, Session, SupabaseClient, User } from "@supabase/supabase-js";
import type { Database, Tables } from "./types";

type ProfileRow = Tables<"profiles">;
type RenderJobRow = Tables<"render_jobs">;

interface MockState {
  session: Session | null;
  profiles: Record<string, ProfileRow>;
  renderJobs: RenderJobRow[];
}

const STORAGE_KEY = "__deewhy_mock_supabase_v1__";

const memoryState: MockState = {
  session: null,
  profiles: {},
  renderJobs: [],
};

function readState(): MockState {
  if (typeof window === "undefined") return memoryState;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return memoryState;
    const parsed = JSON.parse(raw) as Partial<MockState>;
    return {
      session: parsed.session ?? null,
      profiles: parsed.profiles ?? {},
      renderJobs: Array.isArray(parsed.renderJobs) ? parsed.renderJobs : [],
    };
  } catch {
    return memoryState;
  }
}

function writeState(next: MockState): void {
  memoryState.session = next.session;
  memoryState.profiles = next.profiles;
  memoryState.renderJobs = next.renderJobs;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or blocked third-party storage errors.
  }
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function makeMockToken(user: User): string {
  const header = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      role: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24,
    }),
  );
  return `${header}.${payload}.mock-signature`;
}

function stableUserId(email: string): string {
  let hash = 2166136261;
  for (let i = 0; i < email.length; i++) {
    hash ^= email.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `00000000-0000-4000-8000-${hex}0000`;
}

function buildUserAndSession(
  email: string,
  displayName?: string,
): { user: User; session: Session } {
  const normalized = email.trim().toLowerCase() || "guest@deewhyhq.local";
  const id = stableUserId(normalized);
  const now = new Date().toISOString();
  const user: User = {
    id,
    aud: "authenticated",
    role: "authenticated",
    email: normalized,
    email_confirmed_at: now,
    phone: "",
    confirmed_at: now,
    last_sign_in_at: now,
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { display_name: displayName || normalized.split("@")[0] || "Studio User" },
    identities: [],
    created_at: now,
    updated_at: now,
  };
  const access_token = makeMockToken(user);
  const session: Session = {
    access_token,
    refresh_token: "mock-refresh-token",
    expires_in: 86400,
    expires_at: Math.floor(Date.now() / 1000) + 86400,
    token_type: "bearer",
    user,
  };
  return { user, session };
}

type AuthListener = (event: AuthChangeEvent, session: Session | null) => void;
const authListeners = new Set<AuthListener>();

function notifyAuth(event: AuthChangeEvent, session: Session | null) {
  for (const listener of authListeners) {
    try {
      listener(event, session);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function ensureProfile(state: MockState, user: User, displayName?: string): MockState {
  if (state.profiles[user.id]) return state;
  const now = new Date().toISOString();
  const name =
    displayName?.trim() ||
    (typeof user.user_metadata?.["display_name"] === "string"
      ? user.user_metadata["display_name"]
      : "") ||
    user.email?.split("@")[0] ||
    "Studio User";
  return {
    ...state,
    profiles: {
      ...state.profiles,
      [user.id]: {
        id: user.id,
        display_name: name,
        avatar_url: null,
        created_at: now,
        updated_at: now,
      },
    },
  };
}

class MockQueryBuilder {
  private readonly table: "profiles" | "render_jobs";
  private op: "select" | "insert" | "update" | "delete" = "select";
  private filters: Array<{ field: string; value: unknown }> = [];
  private orderBy: { field: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;
  private insertPayload: Record<string, unknown> | null = null;
  private updatePayload: Record<string, unknown> | null = null;
  private expectSingle: "single" | "maybeSingle" | null = null;

  constructor(table: "profiles" | "render_jobs") {
    this.table = table;
  }

  select(_columns?: string) {
    return this;
  }

  insert(values: Record<string, unknown>) {
    this.op = "insert";
    this.insertPayload = values;
    return this;
  }

  update(values: Record<string, unknown>) {
    this.op = "update";
    this.updatePayload = values;
    return this;
  }

  delete() {
    this.op = "delete";
    return this;
  }

  eq(field: string, value: unknown) {
    this.filters.push({ field, value });
    return this;
  }

  order(field: string, opts?: { ascending?: boolean }) {
    this.orderBy = { field, ascending: opts?.ascending ?? true };
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  single() {
    this.expectSingle = "single";
    return this.execute();
  }

  maybeSingle() {
    this.expectSingle = "maybeSingle";
    return this.execute();
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?:
      ((value: { data: unknown; error: Error | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ) {
    return this.execute().then(onfulfilled, onrejected);
  }

  private async execute(): Promise<{ data: unknown; error: Error | null }> {
    const state = readState();
    const currentUserId = state.session?.user?.id ?? "00000000-0000-4000-8000-000000000000";

    if (this.table === "profiles") {
      if (this.op === "update" && this.updatePayload) {
        const idFilter = this.filters.find((f) => f.field === "id")?.value;
        const targetId = typeof idFilter === "string" ? idFilter : currentUserId;
        const existing = state.profiles[targetId];
        if (!existing) return { data: null, error: new Error("Profile not found") };
        const updated: ProfileRow = {
          ...existing,
          ...this.updatePayload,
          updated_at: new Date().toISOString(),
        } as ProfileRow;
        writeState({
          ...state,
          profiles: { ...state.profiles, [targetId]: updated },
        });
        return { data: updated, error: null };
      }

      const idFilter = this.filters.find((f) => f.field === "id")?.value;
      const targetId = typeof idFilter === "string" ? idFilter : currentUserId;
      let profile = state.profiles[targetId] ?? null;
      if (!profile && state.session?.user && state.session.user.id === targetId) {
        const nextState = ensureProfile(state, state.session.user);
        writeState(nextState);
        profile = nextState.profiles[targetId] ?? null;
      }
      if (this.expectSingle === "single" && !profile) {
        return { data: null, error: new Error("Profile not found") };
      }
      return { data: this.expectSingle ? profile : profile ? [profile] : [], error: null };
    }

    // render_jobs table
    if (this.op === "insert" && this.insertPayload) {
      const url = String(this.insertPayload["url"] ?? "");
      if (!/^https?:\/\/[^/\s?#]+\/$/.test(url)) {
        return { data: null, error: new Error("homepage_only") };
      }
      const activeCount = state.renderJobs.filter(
        (j) => j.user_id === currentUserId && (j.status === "queued" || j.status === "rendering"),
      ).length;
      if (activeCount >= 3) {
        return { data: null, error: new Error("active_job_limit") };
      }
      const now = new Date().toISOString();
      const row: RenderJobRow = {
        id: crypto.randomUUID(),
        user_id: currentUserId,
        url,
        host:
          typeof this.insertPayload["host"] === "string"
            ? this.insertPayload["host"]
            : new URL(url).host,
        scroll_speed: String(this.insertPayload["scroll_speed"] ?? "normal"),
        pause_seconds: Number(this.insertPayload["pause_seconds"] ?? 0),
        viewport: String(this.insertPayload["viewport"] ?? "desktop"),
        aspect: String(this.insertPayload["aspect"] ?? "16:10"),
        status: "queued",
        progress: 0,
        phase: null,
        video_path: null,
        error: null,
        estimated_seconds:
          this.insertPayload["estimated_seconds"] != null
            ? Number(this.insertPayload["estimated_seconds"])
            : null,
        duration_seconds: null,
        file_size_bytes: null,
        attempts: 0,
        worker_id: null,
        heartbeat_at: null,
        started_at: null,
        finished_at: null,
        created_at: now,
        updated_at: now,
      };
      writeState({ ...state, renderJobs: [row, ...state.renderJobs] });
      return { data: this.expectSingle ? row : [row], error: null };
    }

    const matches = (row: RenderJobRow) =>
      this.filters.every((f) => (row as Record<string, unknown>)[f.field] === f.value);

    if (this.op === "update" && this.updatePayload) {
      const updatedRows: RenderJobRow[] = [];
      const nextJobs = state.renderJobs.map((row) => {
        if (!matches(row)) return row;
        const next: RenderJobRow = {
          ...row,
          ...this.updatePayload,
          updated_at: new Date().toISOString(),
        } as RenderJobRow;
        updatedRows.push(next);
        return next;
      });
      writeState({ ...state, renderJobs: nextJobs });
      if (this.expectSingle) {
        return { data: updatedRows[0] ?? null, error: null };
      }
      return { data: updatedRows, error: null };
    }

    if (this.op === "delete") {
      const nextJobs = state.renderJobs.filter((row) => !matches(row));
      writeState({ ...state, renderJobs: nextJobs });
      return { data: null, error: null };
    }

    let rows = state.renderJobs.filter(matches);
    if (this.orderBy) {
      const { field, ascending } = this.orderBy;
      rows = [...rows].sort((a, b) => {
        const av = String((a as Record<string, unknown>)[field] ?? "");
        const bv = String((b as Record<string, unknown>)[field] ?? "");
        return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    if (this.limitCount != null) {
      rows = rows.slice(0, this.limitCount);
    }

    if (this.expectSingle === "single") {
      return rows[0]
        ? { data: rows[0], error: null }
        : { data: null, error: new Error("Row not found") };
    }
    if (this.expectSingle === "maybeSingle") {
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }
}

export function createMockSupabaseClient(): SupabaseClient<Database> {
  const client = {
    auth: {
      async getUser() {
        const state = readState();
        return { data: { user: state.session?.user ?? null }, error: null };
      },
      async getSession() {
        const state = readState();
        return { data: { session: state.session }, error: null };
      },
      onAuthStateChange(callback: AuthListener) {
        authListeners.add(callback);
        return {
          data: {
            subscription: {
              id: "mock-sub",
              callback,
              unsubscribe: () => {
                authListeners.delete(callback);
              },
            },
          },
        };
      },
      async signInWithPassword({ email }: { email: string; password: string }) {
        const { user, session } = buildUserAndSession(email);
        const state = ensureProfile(readState(), user);
        writeState({ ...state, session });
        notifyAuth("SIGNED_IN", session);
        return { data: { user, session }, error: null };
      },
      async signUp({
        email,
        options,
      }: {
        email: string;
        password: string;
        options?: { data?: { display_name?: string } };
      }) {
        const displayName = options?.data?.display_name;
        const { user, session } = buildUserAndSession(email, displayName);
        const state = ensureProfile(readState(), user, displayName);
        writeState({ ...state, session });
        notifyAuth("SIGNED_IN", session);
        return { data: { user, session }, error: null };
      },
      async signOut() {
        const state = readState();
        writeState({ ...state, session: null });
        notifyAuth("SIGNED_OUT", null);
        return { error: null };
      },
      async resetPasswordForEmail() {
        return { data: {}, error: null };
      },
      async updateUser() {
        const state = readState();
        return { data: { user: state.session?.user ?? null }, error: null };
      },
      async setSession(tokens: { access_token?: string; refresh_token?: string }) {
        const current = readState();
        if (current.session) {
          return { data: { user: current.session.user, session: current.session }, error: null };
        }
        const { user, session } = buildUserAndSession("guest@deewhyhq.local", "Studio Guest");
        const nextSession = {
          ...session,
          ...(tokens.access_token ? { access_token: tokens.access_token } : {}),
        };
        writeState({ ...ensureProfile(current, user, "Studio Guest"), session: nextSession });
        notifyAuth("SIGNED_IN", nextSession);
        return { data: { user, session: nextSession }, error: null };
      },
      async getClaims(token: string) {
        try {
          const parts = token.split(".");
          if (parts.length !== 3 || !parts[1]) {
            return { data: null, error: new Error("Invalid token") };
          }
          const payload = JSON.parse(fromBase64Url(parts[1])) as { sub?: string; email?: string };
          if (!payload.sub) return { data: null, error: new Error("Missing sub claim") };
          return { data: { claims: payload }, error: null };
        } catch {
          return { data: null, error: new Error("Invalid token") };
        }
      },
    },
    from(table: "profiles" | "render_jobs") {
      return new MockQueryBuilder(table);
    },
    channel(_name: string) {
      const ch = {
        on: () => ch,
        subscribe: () => ch,
      };
      return ch;
    },
    async removeChannel() {
      return "ok";
    },
    async rpc(fn: string, args?: { p_worker_id?: string }) {
      if (fn !== "claim_render_job") return { data: null, error: null };
      const state = readState();
      const oldest = [...state.renderJobs]
        .filter((j) => j.status === "queued")
        .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
      if (!oldest) return { data: null, error: null };
      const now = new Date().toISOString();
      const claimed: RenderJobRow = {
        ...oldest,
        status: "rendering",
        worker_id: args?.p_worker_id ?? "mock-worker",
        attempts: oldest.attempts + 1,
        started_at: now,
        heartbeat_at: now,
        progress: 0,
        phase: "launch",
        error: null,
      };
      writeState({
        ...state,
        renderJobs: state.renderJobs.map((j) => (j.id === claimed.id ? claimed : j)),
      });
      return { data: claimed, error: null };
    },
    storage: {
      from(_bucket: string) {
        return {
          async createSignedUrl() {
            return {
              data: null,
              error: new Error("Storage is not connected in local preview mode."),
            };
          },
          async createSignedUploadUrl(path: string) {
            return { data: { signedUrl: "", path }, error: null };
          },
          async remove() {
            return { data: [], error: null };
          },
        };
      },
    },
  };

  return client as unknown as SupabaseClient<Database>;
}
