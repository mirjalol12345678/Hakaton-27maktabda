(() => {
  "use strict";

  const normalizeApiBase = (base) => String(base || "").trim().replace(/\/+$/, "");
  const expandApiCandidates = (base) => {
    const normalized = normalizeApiBase(base);
    if (!normalized) return [];
    if (normalized.endsWith("/api")) {
      return [normalized];
    }
    return [normalized, `${normalized}/api`];
  };

  const sameOriginApiBase =
    window.location.protocol === "http:" || window.location.protocol === "https:"
      ? normalizeApiBase(`${window.location.origin}/api`)
      : "";
  const isLocalHost =
    window.location.protocol === "file:" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  const isHttpOrigin =
    window.location.protocol === "http:" || window.location.protocol === "https:";
  const isProductionHost = isHttpOrigin && !isLocalHost;
  const metaConfiguredApiBaseRaw = normalizeApiBase(
    document.querySelector('meta[name="hakaton-api-base"]')?.getAttribute("content") || ""
  );
  const windowConfiguredApiBaseRaw = normalizeApiBase(window.HAKATON_API_URL || "");
  const API_OVERRIDE_FLAG_KEY = "hakaton_api_override";
  const configuredApiBaseRaw = normalizeApiBase(localStorage.getItem("hakaton_api_url"));
  const isStorageOverrideExplicit =
    String(localStorage.getItem(API_OVERRIDE_FLAG_KEY) || "").trim() === "1";
  const configuredApiBase =
    configuredApiBaseRaw && configuredApiBaseRaw !== sameOriginApiBase ? configuredApiBaseRaw : "";
  const storageConfiguredApiBase =
    configuredApiBase && (isLocalHost || isStorageOverrideExplicit) ? configuredApiBase : "";
  const storageConfiguredApiBaseSet = new Set(
    expandApiCandidates(storageConfiguredApiBase).map(normalizeApiBase).filter(Boolean)
  );
  const API_BASES = Array.from(
    new Set(
      [
        sameOriginApiBase,
        metaConfiguredApiBaseRaw,
        windowConfiguredApiBaseRaw,
        storageConfiguredApiBase,
        ...(isProductionHost ? [] : ["http://localhost:5000/api"])
      ]
        .flatMap(expandApiCandidates)
        .map(normalizeApiBase)
        .filter(Boolean)
    )
  );
  let activeApiBase =
    API_BASES[0] ||
    (isProductionHost ? sameOriginApiBase : "http://localhost:5000/api");
  const K_USER_TOKEN = "hakaton_user_token";
  const K_USER = "hakaton_user_data";
  const K_ADMIN_TOKEN = "hakaton_admin_token";
  const K_LOCAL_DB = "hakaton_local_demo_db_v2";
  const K_OWN_ACCOUNTS = "hakaton_owned_accounts_v1";
  const DEFAULT_LOCAL_CLOUD_DB_URL = "/_shared/hakaton-state";
  const localCloudMetaDbUrl = String(
    document.querySelector('meta[name="hakaton-cloud-db-url"]')?.getAttribute("content") || ""
  ).trim();
  const localCloudWindowDbUrl = String(window.HAKATON_CLOUD_DB_URL || "").trim();
  const localCloudDbUrl = String(
    localCloudWindowDbUrl || localCloudMetaDbUrl || DEFAULT_LOCAL_CLOUD_DB_URL
  ).trim();
  const localCloudEnabled = isProductionHost && Boolean(localCloudDbUrl);
  const localCloudFreshMs = 900;
  const localCloudFailCooldownMs = 1500;
  const K_REVIEW_NOTICE_SEEN_PREFIX = "hakaton_review_notice_seen_";
  const LOCAL_ADMIN_TOKEN_PREFIX = "local-admin:";
  const LOCAL_ADMIN_PASSWORD_HASH =
    "3bd62f7f9ccb2821f5330bd3a68629ed8b8a1a19370adf7d74636e76a698d430";
  const ACCOUNT_PICKER_LIMIT = 2000;

  let localCloudSyncPromise = Promise.resolve();
  let localCloudLastLoadedAt = 0;
  let localCloudLastFailedAt = 0;
  let localCloudSaveInProgress = false;
  let localCloudPendingSnapshot = null;
  let localCloudWarned = false;
  const crudCloudIdMaps = {
    users: new Map(),
    sections: new Map(),
    tests: new Map(),
    testAttempts: new Map(),
    teams: new Map(),
    teamEvents: new Map(),
    deletedUsers: new Map(),
    deletedTests: new Map(),
    deletedSections: new Map(),
    deletedTeams: new Map()
  };

  const $app = document.getElementById("app");
  const $actions = document.getElementById("topbarActions");
  const $toast = document.getElementById("toast");
  let usingLocalDemoApi = false;

  const state = {
    user: loadJson(K_USER),
    tests: [],
    testSections: [],
    userTeams: [],
    currentTest: null,
    forcedLogoutTimer: null,
    forcedLogoutActive: false,
    adminUsers: [],
    adminSections: [],
    adminSectionTests: [],
    adminAttempts: [],
    adminTeams: [],
    adminActiveSectionId: "",
    adminActiveTeamId: "",
    adminTab: "users",
    adminUserSearch: "",
    adminAttemptSearch: "",
    oldAccounts: [],
    editingTestId: "",
    editingTeamId: "",
    editingUser: null,
    backendPersistent: null,
    backendStorageMode: "",
    loading: false
  };
  const LIVE_SYNC_MS = 2000;
  const AUTO_REFRESH_ENABLED = false;
  const AUTO_REFRESH_IDLE_MS = 5000;
  const AUTO_REFRESH_RENDER_GAP_MS = 6000;
  let liveSyncTimer = null;
  let lastInteractionAt = Date.now();
  let lastAutoRenderAt = 0;
  let lastUserReviewVersion = "";
  let oldAccountsRender = null;

  function loadJson(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch (_e) {
      return null;
    }
  }

  function loadOwnedAccounts() {
    const data = loadJson(K_OWN_ACCOUNTS);
    return Array.isArray(data) ? data : [];
  }

  function saveOwnedAccounts(list) {
    const normalized = Array.isArray(list) ? list : [];
    localStorage.setItem(K_OWN_ACCOUNTS, JSON.stringify(normalized));
  }

  function rememberOwnedAccount(user) {
    if (!user || typeof user !== "object") return;
    const id = cleanText(user.id);
    if (!id) return;
    const entry = {
      id,
      firstName: cleanText(user.firstName),
      lastName: cleanText(user.lastName),
      className: cleanText(user.className),
      phone: cleanText(user.phone),
      updatedAt: cleanText(user.updatedAt) || new Date().toISOString()
    };
    const list = loadOwnedAccounts();
    const index = list.findIndex((item) => cleanText(item.id) === id);
    if (index === -1) {
      list.unshift(entry);
    } else {
      list[index] = { ...list[index], ...entry };
    }
    saveOwnedAccounts(list);
  }

  function removeOwnedAccount(id) {
    const normalizedId = cleanText(id);
    if (!normalizedId) return;
    const list = loadOwnedAccounts().filter((item) => cleanText(item.id) !== normalizedId);
    saveOwnedAccounts(list);
  }

  function clearLiveSyncTimer() {
    if (liveSyncTimer) {
      clearInterval(liveSyncTimer);
      liveSyncTimer = null;
    }
  }

  function canAutoRefreshAdmin() {
    const active = document.activeElement;
    if (!active) {
      return true;
    }
    const tag = String(active.tagName || "").toUpperCase();
    return !["INPUT", "TEXTAREA", "SELECT"].includes(tag);
  }

  function markInteraction() {
    lastInteractionAt = Date.now();
  }

  function isUserActive() {
    return Date.now() - lastInteractionAt < AUTO_REFRESH_IDLE_MS;
  }

  function canAutoRenderNow() {
    return Date.now() - lastAutoRenderAt >= AUTO_REFRESH_RENDER_GAP_MS;
  }

  ["keydown", "pointerdown", "wheel", "touchstart", "scroll", "focusin"].forEach((eventName) => {
    window.addEventListener(eventName, markInteraction, { passive: true, capture: true });
  });

  function startLiveSync(page) {
    clearLiveSyncTimer();
    if (!localCloudEnabled || !AUTO_REFRESH_ENABLED) {
      return;
    }
    if (page !== "register" && page !== "profile" && page !== "admin") {
      return;
    }

    liveSyncTimer = setInterval(async () => {
      if (state.loading) {
        return;
      }
      if (state.forcedLogoutActive) {
        return;
      }
      if (document.hidden) {
        return;
      }
      const currentPage = route().page;
      if (currentPage !== page) {
        clearLiveSyncTimer();
        return;
      }
      if (page === "register") {
        await loadLocalDbFromCloud({ force: true });
        return;
      }
      const userActive = isUserActive();
      if (userActive || (page === "admin" && (state.adminTab === "tests" || !canAutoRefreshAdmin()))) {
        await loadLocalDbFromCloud({ force: true });
        if (page === "profile") {
          try {
            const db = readLocalDb();
            const user = requireLocalUser(getUserToken(), db);
            const nextVersion = getReviewNoticeVersion(user);
            const prevVersion = lastUserReviewVersion || getReviewNoticeVersion(state.user);
            if (nextVersion && nextVersion !== prevVersion && canAutoRenderNow()) {
              lastAutoRenderAt = Date.now();
              await renderProfile({ silent: true });
            }
          } catch (_error) {
            // ignore
          }
        }
        return;
      }
      if (!canAutoRenderNow()) {
        return;
      }
      lastAutoRenderAt = Date.now();
      try {
        if (page === "profile") {
          await renderProfile({ silent: true });
        } else {
          await renderAdmin(state.adminUserSearch, state.adminAttemptSearch, { silent: true });
        }
      } catch (_error) {
        // ignore
      }
    }, LIVE_SYNC_MS);
  }

  function sessionGet(key) {
    try {
      return sessionStorage.getItem(key) || "";
    } catch (_error) {
      return "";
    }
  }

  function sessionSet(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch (_error) {
      // ignore
    }
  }

  function hasExplicitApiOverride() {
    return String(localStorage.getItem(API_OVERRIDE_FLAG_KEY) || "").trim() === "1";
  }

  function isStorageOverrideBase(base) {
    return storageConfiguredApiBaseSet.has(normalizeApiBase(base));
  }

  function clearStoredApiOverride(reason) {
    const storedBase = normalizeApiBase(localStorage.getItem("hakaton_api_url"));
    const hasExplicit = hasExplicitApiOverride();
    const shouldClear = hasExplicit || (storedBase && storedBase !== sameOriginApiBase);
    if (!shouldClear) {
      return;
    }

    localStorage.removeItem("hakaton_api_url");
    localStorage.removeItem(API_OVERRIDE_FLAG_KEY);
    console.warn("[API] LocalStorage API override o'chirildi:", reason);
  }

  function persistWorkingApiBase(base) {
    const normalized = normalizeApiBase(base);
    if (!normalized) {
      return;
    }

    const explicitOverrideEnabled = hasExplicitApiOverride();
    if (normalized === sameOriginApiBase || isLocalHost || explicitOverrideEnabled) {
      localStorage.setItem("hakaton_api_url", normalized);
    }
  }

  function getUserToken() {
    return localStorage.getItem(K_USER_TOKEN) || "";
  }

  function getAdminToken() {
    return localStorage.getItem(K_ADMIN_TOKEN) || "";
  }

  function setUserSession(token, user) {
    if (getAdminToken()) {
      clearAdminToken();
    }
    localStorage.setItem(K_USER_TOKEN, token);
    localStorage.setItem(K_USER, JSON.stringify(user));
    state.user = user;
  }

  function clearUserSession() {
    localStorage.removeItem(K_USER_TOKEN);
    localStorage.removeItem(K_USER);
    state.user = null;
    state.tests = [];
    state.testSections = [];
    state.userTeams = [];
    state.currentTest = null;
    state.forcedLogoutActive = false;
    lastUserReviewVersion = "";
    if (state.forcedLogoutTimer) {
      clearTimeout(state.forcedLogoutTimer);
      state.forcedLogoutTimer = null;
    }
  }

  function setAdminToken(token) {
    localStorage.setItem(K_ADMIN_TOKEN, token);
  }

  function clearAdminToken() {
    localStorage.removeItem(K_ADMIN_TOKEN);
    state.adminUsers = [];
    state.adminSections = [];
    state.adminSectionTests = [];
    state.adminAttempts = [];
    state.adminTeams = [];
    state.adminActiveSectionId = "";
    state.adminActiveTeamId = "";
    state.adminTab = "users";
    state.adminUserSearch = "";
    state.adminAttemptSearch = "";
    state.editingTestId = "";
    state.editingTeamId = "";
  }

  function toast(type, text, duration = 2800) {
    $toast.className = `toast ${type}`;
    $toast.textContent = text;
    setTimeout(() => ($toast.className = "toast hidden"), Math.max(1200, Number(duration) || 2800));
  }

  function h(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function cleanText(value) {
    return String(value || "").trim();
  }

  function normalizeNamePart(value) {
    return cleanText(value)
      .normalize("NFKD")
      .replace(/[\u2018\u2019\u02bb`']/g, "'")
      .replace(/\s+/g, " ")
      .toLocaleLowerCase("uz-UZ");
  }

  function makeUserNameKey(firstName, lastName) {
    const first = normalizeNamePart(firstName);
    const last = normalizeNamePart(lastName);
    if (!first || !last) {
      return "";
    }
    return `${first}|${last}`;
  }

  async function sha256Hex(value) {
    if (!window.crypto || !window.crypto.subtle) {
      return "crypto-unavailable";
    }
    const text = new TextEncoder().encode(String(value || ""));
    const hash = await window.crypto.subtle.digest("SHA-256", text);
    return Array.from(new Uint8Array(hash))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function normalizePhone(phone) {
    const digits = cleanText(phone).replace(/\D/g, "");
    if (!digits) return "";
    return `+${digits}`;
  }

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `id_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }

  function createDefaultLocalDb() {
    return {
      users: [],
      sections: [],
      tests: [],
      testAttempts: [],
      verificationCodes: {},
      teams: [],
      teamEvents: [],
      deletedUsers: [],
      deletedTests: [],
      deletedSections: [],
      deletedTeams: []
    };
  }

  function normalizeDeletedItems(listInput) {
    const map = new Map();
    const source = Array.isArray(listInput) ? listInput : [];
    for (const row of source) {
      const id = cleanText(row?.id);
      if (!id) continue;
      const deletedAt = cleanText(row?.deletedAt) || new Date().toISOString();
      const prev = map.get(id);
      if (!prev || toEpoch(deletedAt) >= toEpoch(prev.deletedAt)) {
        map.set(id, { id, deletedAt });
      }
    }
    return [...map.values()];
  }

  function buildDeletedIdSet(listInput) {
    return new Set(normalizeDeletedItems(listInput).map((item) => item.id));
  }

  function normalizeLocalDb(dbInput) {
    let db = dbInput && typeof dbInput === "object" ? dbInput : createDefaultLocalDb();
    db.deletedUsers = normalizeDeletedItems(db.deletedUsers);
    db.deletedTests = normalizeDeletedItems(db.deletedTests);
    db.deletedSections = normalizeDeletedItems(db.deletedSections);
    db.deletedTeams = normalizeDeletedItems(db.deletedTeams);
    const deletedUsers = buildDeletedIdSet(db.deletedUsers);
    const deletedTests = buildDeletedIdSet(db.deletedTests);
    const deletedSections = buildDeletedIdSet(db.deletedSections);
    const deletedTeams = buildDeletedIdSet(db.deletedTeams);

    if (!Array.isArray(db.users)) db.users = [];
    db.users = db.users.map((user) => ({
      ...user,
      phone: normalizePhone(user.phone),
      nameKey: cleanText(user.nameKey) || makeUserNameKey(user.firstName, user.lastName),
      status: ["pending", "passed", "failed"].includes(cleanText(user.status))
        ? cleanText(user.status)
        : "pending",
      statusNote: cleanText(user.statusNote)
    }));
    db.users = db.users.filter((user) => !deletedUsers.has(cleanText(user.id)));

    if (!Array.isArray(db.sections)) db.sections = [];
    db.sections = db.sections.filter((section) => !deletedSections.has(cleanText(section.id)));
    if (!Array.isArray(db.tests)) db.tests = [];
    db.tests = db.tests.filter((test) => !deletedTests.has(cleanText(test.id)));
    if (
      db.tests.length === 1 &&
      (db.tests[0]?.title === "Demo test" || db.tests[0]?.title === "Namunaviy test") &&
      db.tests[0]?.description === "Demo rejim uchun namunaviy test"
    ) {
      db.tests = [];
    }
    if (db.sections.length === 1 && db.sections[0]?.name === "Demo bo'lim") {
      db.sections = [];
    }

    if (db.tests.length > 0 && db.sections.length === 0) {
      const defaultSectionId = makeId();
      db.sections.push({
        id: defaultSectionId,
        name: "Umumiy bo'lim",
        description: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      db.tests = db.tests.map((test) => ({ ...test, sectionId: defaultSectionId }));
    }

    const validSectionIds = new Set(db.sections.map((item) => item.id));
    if (db.tests.some((test) => !test.sectionId || !validSectionIds.has(test.sectionId))) {
      let fallback = db.sections[0];
      if (!fallback) {
        fallback = {
          id: makeId(),
          name: "Umumiy bo'lim",
          description: "",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        db.sections.push(fallback);
        validSectionIds.add(fallback.id);
      }
      db.tests = db.tests.map((test) =>
        test.sectionId && validSectionIds.has(test.sectionId)
          ? test
          : { ...test, sectionId: fallback.id }
      );
    }
    if (!Array.isArray(db.testAttempts)) db.testAttempts = [];
    db.testAttempts = db.testAttempts.map((attempt) => ({
      ...attempt,
      reviewStatus: ["pending", "passed", "failed"].includes(cleanText(attempt.reviewStatus))
        ? cleanText(attempt.reviewStatus)
        : "pending",
      reviewNote: cleanText(attempt.reviewNote),
      reviewedAt: attempt.reviewedAt || null
    }));
    db.testAttempts = db.testAttempts.filter((attempt) => {
      const userId = cleanText(attempt.userId);
      return !userId || !deletedUsers.has(userId);
    });

    if (!Array.isArray(db.teams)) db.teams = [];
    db.teams = db.teams
      .filter((team) => !deletedTeams.has(cleanText(team.id)))
      .map((team) => ({
        ...team,
        members: Array.from(
          new Set(
            (Array.isArray(team.members) ? team.members : [])
              .map((id) => cleanText(id))
              .filter(Boolean)
          )
        )
      }));
    const activeUserIds = new Set(db.users.map((user) => cleanText(user.id)).filter(Boolean));
    db.teams = db.teams.map((team) => ({
      ...team,
      members: team.members.filter((memberId) => activeUserIds.has(memberId))
    }));

    if (!Array.isArray(db.teamEvents)) db.teamEvents = [];
    db.teamEvents = db.teamEvents
      .map((event) => ({
        ...event,
        id: cleanText(event.id) || makeId(),
        type: cleanText(event.type),
        message: cleanText(event.message),
        teamId: cleanText(event.teamId),
        teamName: cleanText(event.teamName),
        createdAt: cleanText(event.createdAt) || new Date().toISOString(),
        userIds: Array.from(
          new Set(
            (Array.isArray(event.userIds) ? event.userIds : [])
              .map((id) => cleanText(id))
              .filter(Boolean)
          )
        )
      }))
      .filter((event) => event.type && event.userIds.length > 0);
    if (!db.verificationCodes || typeof db.verificationCodes !== "object") db.verificationCodes = {};
    return db;
  }

  function readLocalDb() {
    const db = normalizeLocalDb(loadJson(K_LOCAL_DB));
    localStorage.setItem(K_LOCAL_DB, JSON.stringify(db));
    return db;
  }

  function toEpoch(value) {
    const raw = cleanText(value);
    if (!raw) return 0;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function getUserIdentityKey(user) {
    if (!user || typeof user !== "object") return "";
    const nameKey = cleanText(user.nameKey) || makeUserNameKey(user.firstName, user.lastName);
    if (nameKey) {
      return `name:${nameKey}`;
    }
    const phone = normalizePhone(user.phone);
    if (phone) {
      return `phone:${phone}`;
    }
    const id = cleanText(user.id);
    return id ? `id:${id}` : "";
  }

  function addTombstone(db, tombstoneKey, id) {
    const normalizedId = cleanText(id);
    if (!normalizedId || !Array.isArray(db?.[tombstoneKey])) return;
    const now = new Date().toISOString();
    const index = db[tombstoneKey].findIndex((item) => cleanText(item?.id) === normalizedId);
    if (index === -1) {
      db[tombstoneKey].push({ id: normalizedId, deletedAt: now });
      return;
    }
    db[tombstoneKey][index] = {
      id: normalizedId,
      deletedAt: now
    };
  }

  function mergeDeletedLists(remoteList, localList) {
    return mergeByKey(
      normalizeDeletedItems(remoteList),
      normalizeDeletedItems(localList),
      (item) => cleanText(item?.id)
    ).map((item) => ({
      id: cleanText(item?.id),
      deletedAt: cleanText(item?.deletedAt) || new Date().toISOString()
    }));
  }

  function mergeByKey(remoteList, localList, keySelector) {
    const merged = new Map();
    const all = [...(Array.isArray(remoteList) ? remoteList : []), ...(Array.isArray(localList) ? localList : [])];

    for (const item of all) {
      const key = cleanText(keySelector(item));
      if (!key) continue;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, item);
        continue;
      }
      const prevTime = Math.max(toEpoch(prev.updatedAt), toEpoch(prev.createdAt));
      const itemTime = Math.max(toEpoch(item.updatedAt), toEpoch(item.createdAt));
      merged.set(key, itemTime >= prevTime ? item : prev);
    }

    return [...merged.values()];
  }

  function mergeLocalDbSnapshots(remoteSnapshot, localSnapshot) {
    const remote = normalizeLocalDb(remoteSnapshot);
    const local = normalizeLocalDb(localSnapshot);

    const deletedUsers = mergeDeletedLists(remote.deletedUsers, local.deletedUsers);
    const deletedTests = mergeDeletedLists(remote.deletedTests, local.deletedTests);
    const deletedSections = mergeDeletedLists(remote.deletedSections, local.deletedSections);
    const deletedTeams = mergeDeletedLists(remote.deletedTeams, local.deletedTeams);
    const deletedUserIds = new Set(deletedUsers.map((item) => item.id));
    const deletedTestIds = new Set(deletedTests.map((item) => item.id));
    const deletedSectionIds = new Set(deletedSections.map((item) => item.id));
    const deletedTeamIds = new Set(deletedTeams.map((item) => item.id));

    const users = mergeByKey(remote.users, local.users, (item) => getUserIdentityKey(item))
      .filter((item) => !deletedUserIds.has(cleanText(item?.id)));
    const sections = mergeByKey(remote.sections, local.sections, (item) => item?.id || "")
      .filter((item) => !deletedSectionIds.has(cleanText(item?.id)));
    const tests = mergeByKey(remote.tests, local.tests, (item) => item?.id || "")
      .filter((item) => !deletedTestIds.has(cleanText(item?.id)));
    const testAttempts = mergeByKey(
      remote.testAttempts,
      local.testAttempts,
      (item) => item?.id || `${item?.userId || ""}:${item?.testId || ""}:${item?.createdAt || ""}`
    ).filter((item) => !deletedUserIds.has(cleanText(item?.userId)));
    const teams = mergeByKey(remote.teams, local.teams, (item) => item?.id || "")
      .filter((item) => !deletedTeamIds.has(cleanText(item?.id)));
    const teamEvents = mergeByKey(remote.teamEvents, local.teamEvents, (item) => item?.id || "");

    return normalizeLocalDb({
      users,
      sections,
      tests,
      testAttempts,
      teams,
      teamEvents,
      deletedUsers,
      deletedTests,
      deletedSections,
      deletedTeams,
      verificationCodes: {
        ...(remote.verificationCodes || {}),
        ...(local.verificationCodes || {})
      }
    });
  }

  function runLocalCloudLocked(worker) {
    localCloudSyncPromise = localCloudSyncPromise.then(worker, worker);
    return localCloudSyncPromise;
  }

  function isLocalCloudFailCooldownActive() {
    return localCloudLastFailedAt > 0 && Date.now() - localCloudLastFailedAt < localCloudFailCooldownMs;
  }

  function isCrudCrudCloudProvider() {
    return /crudcrud\.com\/api\//i.test(localCloudDbUrl);
  }

  function getCrudCollectionUrl(resourceName) {
    return `${String(localCloudDbUrl || "").replace(/\/+$/, "")}/${resourceName}`;
  }

  function getCrudKey(listName, item) {
    if (listName === "users") {
      return cleanText(item?.id || item?.phone);
    }
    if (listName === "testAttempts") {
      return cleanText(item?.id || `${item?.userId || ""}:${item?.testId || ""}:${item?.createdAt || ""}`);
    }
    if (
      listName === "teams" ||
      listName === "teamEvents" ||
      listName === "deletedUsers" ||
      listName === "deletedTests" ||
      listName === "deletedSections" ||
      listName === "deletedTeams"
    ) {
      return cleanText(item?.id);
    }
    return cleanText(item?.id);
  }

  function toCrudPayload(item) {
    const payload = { ...(item || {}) };
    delete payload._id;
    return payload;
  }

  async function fetchCrudCollection(resourceName) {
    const response = await fetch(getCrudCollectionUrl(resourceName), {
      method: "GET",
      headers: {
        Accept: "application/json"
      },
      cache: "no-store"
    });

    if (!response.ok && response.status !== 404) {
      throw new Error(`cloud-get-${resourceName}-${response.status}`);
    }

    const rows = response.status === 404 ? [] : await response.json().catch(() => []);
    return Array.isArray(rows) ? rows : [];
  }

  function hydrateCrudIdMap(listName, rows) {
    const map = crudCloudIdMaps[listName];
    if (!map) return;
    map.clear();
    for (const row of rows) {
      const key = getCrudKey(listName, row);
      const remoteId = cleanText(row?._id);
      if (key && remoteId) {
        map.set(key, remoteId);
      }
    }
  }

  async function loadLocalDbFromCloud({ force = false } = {}) {
    if (!localCloudEnabled) {
      return readLocalDb();
    }

    if (!force && Date.now() - localCloudLastLoadedAt < localCloudFreshMs) {
      return readLocalDb();
    }

    if (!force && isLocalCloudFailCooldownActive()) {
      return readLocalDb();
    }

    return runLocalCloudLocked(async () => {
      if (!force && Date.now() - localCloudLastLoadedAt < localCloudFreshMs) {
        return readLocalDb();
      }

      try {
        let remoteSnapshot = createDefaultLocalDb();

        if (isCrudCrudCloudProvider()) {
          const [usersRows, sectionsRows, testsRows, attemptsRows, teamsRows, teamEventsRows, deletedUsersRows, deletedTestsRows, deletedSectionsRows, deletedTeamsRows] = await Promise.all([
            fetchCrudCollection("hakaton_users"),
            fetchCrudCollection("hakaton_sections"),
            fetchCrudCollection("hakaton_tests"),
            fetchCrudCollection("hakaton_attempts"),
            fetchCrudCollection("hakaton_teams"),
            fetchCrudCollection("hakaton_team_events"),
            fetchCrudCollection("hakaton_deleted_users"),
            fetchCrudCollection("hakaton_deleted_tests"),
            fetchCrudCollection("hakaton_deleted_sections"),
            fetchCrudCollection("hakaton_deleted_teams")
          ]);

          hydrateCrudIdMap("users", usersRows);
          hydrateCrudIdMap("sections", sectionsRows);
          hydrateCrudIdMap("tests", testsRows);
          hydrateCrudIdMap("testAttempts", attemptsRows);
          hydrateCrudIdMap("teams", teamsRows);
          hydrateCrudIdMap("teamEvents", teamEventsRows);
          hydrateCrudIdMap("deletedUsers", deletedUsersRows);
          hydrateCrudIdMap("deletedTests", deletedTestsRows);
          hydrateCrudIdMap("deletedSections", deletedSectionsRows);
          hydrateCrudIdMap("deletedTeams", deletedTeamsRows);

          remoteSnapshot = normalizeLocalDb({
            users: usersRows.map(toCrudPayload),
            sections: sectionsRows.map(toCrudPayload),
            tests: testsRows.map(toCrudPayload),
            testAttempts: attemptsRows.map(toCrudPayload),
            teams: teamsRows.map(toCrudPayload),
            teamEvents: teamEventsRows.map(toCrudPayload),
            deletedUsers: deletedUsersRows.map(toCrudPayload),
            deletedTests: deletedTestsRows.map(toCrudPayload),
            deletedSections: deletedSectionsRows.map(toCrudPayload),
            deletedTeams: deletedTeamsRows.map(toCrudPayload),
            verificationCodes: {}
          });
        } else {
          const response = await fetch(localCloudDbUrl, {
            method: "GET",
            headers: {
              Accept: "application/json"
            },
            cache: "no-store"
          });

          if (!response.ok && response.status !== 404) {
            throw new Error(`cloud-get-${response.status}`);
          }

          remoteSnapshot =
            response.status === 404
              ? createDefaultLocalDb()
              : await response.json().catch(() => createDefaultLocalDb());
        }

        const merged = mergeLocalDbSnapshots(remoteSnapshot, readLocalDb());
        localStorage.setItem(K_LOCAL_DB, JSON.stringify(merged));
        localCloudLastLoadedAt = Date.now();
        localCloudLastFailedAt = 0;
        localCloudWarned = false;
        state.backendPersistent = true;
        state.backendStorageMode = "demo-cloud";
        return merged;
      } catch (error) {
        localCloudLastFailedAt = Date.now();
        state.backendPersistent = false;
        state.backendStorageMode = "demo-memory";
        if (!localCloudWarned) {
          localCloudWarned = true;
          console.warn("Cloud fallback vaqtincha ishlamadi:", error?.message || error);
        }
        return readLocalDb();
      }
    });
  }

  async function saveLocalDbToCloud(dbSnapshot) {
    if (!localCloudEnabled) {
      return false;
    }

    const localSnapshot = normalizeLocalDb(dbSnapshot);
    return runLocalCloudLocked(async () => {
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          let remoteSnapshot = createDefaultLocalDb();
          let merged = createDefaultLocalDb();

          if (isCrudCrudCloudProvider()) {
            const [usersRows, sectionsRows, testsRows, attemptsRows, teamsRows, teamEventsRows, deletedUsersRows, deletedTestsRows, deletedSectionsRows, deletedTeamsRows] = await Promise.all([
              fetchCrudCollection("hakaton_users"),
              fetchCrudCollection("hakaton_sections"),
              fetchCrudCollection("hakaton_tests"),
              fetchCrudCollection("hakaton_attempts"),
              fetchCrudCollection("hakaton_teams"),
              fetchCrudCollection("hakaton_team_events"),
              fetchCrudCollection("hakaton_deleted_users"),
              fetchCrudCollection("hakaton_deleted_tests"),
              fetchCrudCollection("hakaton_deleted_sections"),
              fetchCrudCollection("hakaton_deleted_teams")
            ]);

            remoteSnapshot = normalizeLocalDb({
              users: usersRows.map(toCrudPayload),
              sections: sectionsRows.map(toCrudPayload),
              tests: testsRows.map(toCrudPayload),
              testAttempts: attemptsRows.map(toCrudPayload),
              teams: teamsRows.map(toCrudPayload),
              teamEvents: teamEventsRows.map(toCrudPayload),
              deletedUsers: deletedUsersRows.map(toCrudPayload),
              deletedTests: deletedTestsRows.map(toCrudPayload),
              deletedSections: deletedSectionsRows.map(toCrudPayload),
              deletedTeams: deletedTeamsRows.map(toCrudPayload),
              verificationCodes: {}
            });
            merged = mergeLocalDbSnapshots(remoteSnapshot, localSnapshot);

            const syncCollection = async (listName, resourceName, items) => {
              const currentRows = await fetchCrudCollection(resourceName);
              hydrateCrudIdMap(listName, currentRows);
              const idMap = crudCloudIdMaps[listName];
              const keepKeys = new Set();
              for (const item of items) {
                const key = getCrudKey(listName, item);
                if (!key) continue;
                keepKeys.add(key);
                const payload = toCrudPayload(item);
                const remoteId = cleanText(idMap.get(key));

                if (remoteId) {
                  const putResponse = await fetch(`${getCrudCollectionUrl(resourceName)}/${remoteId}`, {
                    method: "PUT",
                    headers: {
                      "Content-Type": "application/json",
                      Accept: "application/json"
                    },
                    body: JSON.stringify(payload)
                  });
                  if (putResponse.status === 404) {
                    idMap.delete(key);
                    continue;
                  }
                  if (!putResponse.ok) {
                    throw new Error(`cloud-put-${resourceName}-${putResponse.status}`);
                  }
                } else {
                  const postResponse = await fetch(getCrudCollectionUrl(resourceName), {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      Accept: "application/json"
                    },
                    body: JSON.stringify(payload)
                  });
                  if (!postResponse.ok) {
                    throw new Error(`cloud-post-${resourceName}-${postResponse.status}`);
                  }
                  const created = await postResponse.json().catch(() => null);
                  const createdId = cleanText(created?._id);
                  if (createdId) {
                    idMap.set(key, createdId);
                  }
                }
              }

              for (const [remoteKey, remoteId] of [...idMap.entries()]) {
                if (keepKeys.has(remoteKey)) continue;
                const deleteRes = await fetch(`${getCrudCollectionUrl(resourceName)}/${remoteId}`, {
                  method: "DELETE",
                  headers: {
                    Accept: "application/json"
                  }
                });
                if (deleteRes.status !== 404 && !deleteRes.ok) {
                  throw new Error(`cloud-delete-${resourceName}-${deleteRes.status}`);
                }
                idMap.delete(remoteKey);
              }
            };

            await syncCollection("users", "hakaton_users", merged.users || []);
            await syncCollection("sections", "hakaton_sections", merged.sections || []);
            await syncCollection("tests", "hakaton_tests", merged.tests || []);
            await syncCollection("testAttempts", "hakaton_attempts", merged.testAttempts || []);
            await syncCollection("teams", "hakaton_teams", merged.teams || []);
            await syncCollection("teamEvents", "hakaton_team_events", merged.teamEvents || []);
            await syncCollection("deletedUsers", "hakaton_deleted_users", merged.deletedUsers || []);
            await syncCollection("deletedTests", "hakaton_deleted_tests", merged.deletedTests || []);
            await syncCollection("deletedSections", "hakaton_deleted_sections", merged.deletedSections || []);
            await syncCollection("deletedTeams", "hakaton_deleted_teams", merged.deletedTeams || []);
          } else {
            let etag = "";
            const getResponse = await fetch(localCloudDbUrl, {
              method: "GET",
              headers: {
                Accept: "application/json"
              },
              cache: "no-store"
            });

            if (getResponse.ok) {
              remoteSnapshot = await getResponse.json().catch(() => createDefaultLocalDb());
              etag = cleanText(getResponse.headers.get("etag"));
            } else if (getResponse.status !== 404) {
              throw new Error(`cloud-get-${getResponse.status}`);
            }

            merged = mergeLocalDbSnapshots(remoteSnapshot, localSnapshot);
            const headers = {
              "Content-Type": "application/json",
              Accept: "application/json"
            };
            if (etag) {
              headers["If-Match"] = etag;
            }

            const putResponse = await fetch(localCloudDbUrl, {
              method: "PUT",
              headers,
              body: JSON.stringify(merged)
            });

            if (putResponse.status === 412) {
              continue;
            }
            if (!putResponse.ok) {
              throw new Error(`cloud-put-${putResponse.status}`);
            }
          }

          localStorage.setItem(K_LOCAL_DB, JSON.stringify(merged));
          localCloudLastLoadedAt = Date.now();
          localCloudLastFailedAt = 0;
          localCloudWarned = false;
          state.backendPersistent = true;
          state.backendStorageMode = "demo-cloud";
          return true;
        }

        throw new Error("cloud-save-retry-limit");
      } catch (error) {
        localCloudLastFailedAt = Date.now();
        state.backendPersistent = false;
        state.backendStorageMode = "demo-memory";
        if (!localCloudWarned) {
          localCloudWarned = true;
          console.warn("Cloud fallback saqlashda xato:", error?.message || error);
        }
        return false;
      }
    });
  }

  function queueLocalCloudSave(dbSnapshot) {
    if (!localCloudEnabled) {
      return;
    }

    localCloudPendingSnapshot = normalizeLocalDb(dbSnapshot);
    if (localCloudSaveInProgress) {
      return;
    }

    localCloudSaveInProgress = true;
    Promise.resolve().then(async () => {
      while (localCloudPendingSnapshot) {
        const current = localCloudPendingSnapshot;
        localCloudPendingSnapshot = null;
        await saveLocalDbToCloud(current);
      }
      localCloudSaveInProgress = false;
    });
  }

  function writeLocalDb(db, options = {}) {
    const normalized = normalizeLocalDb(db);
    localStorage.setItem(K_LOCAL_DB, JSON.stringify(normalized));
    if (localCloudEnabled && options.skipCloudSync !== true) {
      queueLocalCloudSave(normalized);
    }
    return normalized;
  }

  async function writeLocalDbAndSyncNow(db) {
    const normalized = writeLocalDb(db);
    if (localCloudEnabled) {
      await saveLocalDbToCloud(normalized);
      await loadLocalDbFromCloud({ force: true });
    }
    return normalized;
  }

  function getLocalPublicUser(user) {
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      className: user.className,
      phone: user.phone,
      status: user.status,
      statusNote: user.statusNote || "",
      updatedAt: user.updatedAt || null
    };
  }

  function getReviewNoticeVersion(user) {
    const status = cleanText(user?.status).toLowerCase();
    const note = cleanText(user?.statusNote);
    const updatedAt = cleanText(user?.updatedAt);
    return `${status}|${note}|${updatedAt}`;
  }

  function getReviewNoticeStorageKey(user) {
    const userId = cleanText(user?.id);
    if (!userId) {
      return "";
    }
    return `${K_REVIEW_NOTICE_SEEN_PREFIX}${userId}`;
  }

  function hasSeenReviewNotice(user) {
    const key = getReviewNoticeStorageKey(user);
    if (!key) {
      return false;
    }
    return sessionGet(key) === getReviewNoticeVersion(user);
  }

  function markReviewNoticeSeen(user) {
    const key = getReviewNoticeStorageKey(user);
    if (!key) {
      return;
    }
    sessionSet(key, getReviewNoticeVersion(user));
  }

  function getLocalSectionById(db, sectionId) {
    return db.sections.find((item) => item.id === sectionId) || null;
  }

  function buildLocalSectionPayload(section) {
    return {
      id: section.id,
      name: section.name,
      description: section.description || "",
      createdAt: section.createdAt
    };
  }

  function buildLocalTestPayload(test) {
    return {
      id: test.id,
      title: test.title,
      description: test.description || "",
      isActive: test.isActive !== false,
      questionCount: Array.isArray(test.questions) ? test.questions.length : 0,
      createdAt: test.createdAt
    };
  }

  function buildLocalSectionsWithTests(db) {
    return db.sections
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((section) => {
        const tests = db.tests
          .filter((test) => test.sectionId === section.id && test.isActive !== false)
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
          .map(buildLocalTestPayload);
        return {
          ...buildLocalSectionPayload(section),
          testCount: tests.length,
          tests
        };
      });
  }

  function buildTeamPayload(team, db) {
    const members = (Array.isArray(team.members) ? team.members : [])
      .map((memberId) => db.users.find((user) => user.id === memberId))
      .filter(Boolean)
      .map((user) => ({
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        className: user.className,
        phone: user.phone
      }));
    return {
      id: team.id,
      name: team.name,
      description: cleanText(team.description),
      createdAt: team.createdAt,
      updatedAt: team.updatedAt || team.createdAt,
      memberCount: members.length,
      members
    };
  }

  function buildUserTeams(db, userId) {
    const normalizedUserId = cleanText(userId);
    if (!normalizedUserId) return [];
    return db.teams
      .filter((team) => Array.isArray(team.members) && team.members.includes(normalizedUserId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((team) => ({
        id: team.id,
        name: team.name,
        description: cleanText(team.description),
        members: (team.members || [])
          .map((memberId) => db.users.find((user) => user.id === memberId))
          .filter(Boolean)
          .map((user) => ({
            id: user.id,
            firstName: user.firstName,
            lastName: user.lastName,
            className: user.className,
            phone: user.phone
          }))
      }));
  }

  function pushTeamRemovalEvent(db, team, removedUserIds) {
    const users = Array.from(new Set((removedUserIds || []).map((id) => cleanText(id)).filter(Boolean)));
    if (!users.length) return;
    db.teamEvents.push({
      id: makeId(),
      type: "team-removed",
      teamId: cleanText(team?.id),
      teamName: cleanText(team?.name),
      message: "Jamoangiz chetlashtirildi",
      userIds: users,
      createdAt: new Date().toISOString()
    });
  }

  function consumeUserTeamEvent(db, userId) {
    const normalizedUserId = cleanText(userId);
    if (!normalizedUserId) return null;
    const sorted = db.teamEvents
      .filter((event) => Array.isArray(event.userIds) && event.userIds.includes(normalizedUserId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const event = sorted[0];
    if (!event) return null;

    event.userIds = event.userIds.filter((id) => cleanText(id) !== normalizedUserId);
    db.teamEvents = db.teamEvents.filter((item) => Array.isArray(item.userIds) && item.userIds.length > 0);
    return {
      type: cleanText(event.type),
      message: cleanText(event.message) || "Jamoangiz chetlashtirildi",
      teamName: cleanText(event.teamName)
    };
  }

  function upsertLocalUser(db, data, phone) {
    const normalizedPhone = normalizePhone(phone);
    const firstName = cleanText(data.firstName);
    const lastName = cleanText(data.lastName);
    const className = cleanText(data.className);
    const nameKey = makeUserNameKey(firstName, lastName);

    const byName = db.users.find(
      (item) => (cleanText(item.nameKey) || makeUserNameKey(item.firstName, item.lastName)) === nameKey
    );
    const byPhone = db.users.find((item) => normalizePhone(item.phone) === normalizedPhone);

    if (byName && byPhone && byName.id !== byPhone.id) {
      throw createApiError(409, "Bu ism-familiya va telefon turli akkauntlarga bog'langan.");
    }
    if (byName && normalizePhone(byName.phone) && normalizePhone(byName.phone) !== normalizedPhone) {
      throw createApiError(
        409,
        "Bu ism-familiya allaqachon band. Faqat oldingi telefon raqami bilan kirish mumkin."
      );
    }
    if (
      byPhone &&
      (cleanText(byPhone.nameKey) || makeUserNameKey(byPhone.firstName, byPhone.lastName)) !== nameKey
    ) {
      throw createApiError(409, "Bu telefon boshqa foydalanuvchiga biriktirilgan.");
    }

    let user = byName || byPhone || null;
    if (!user) {
      user = {
        id: makeId(),
        firstName,
        lastName,
        className,
        phone: normalizedPhone,
        nameKey,
        telegramChatId: null,
        status: "pending",
        statusNote: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      db.users.push(user);
      return user;
    }

    user.firstName = firstName;
    user.lastName = lastName;
    user.className = className;
    user.phone = normalizedPhone;
    user.nameKey = nameKey;
    if (!Object.prototype.hasOwnProperty.call(user, "statusNote")) {
      user.statusNote = "";
    }
    user.updatedAt = new Date().toISOString();
    return user;
  }

  function createApiError(status, message, payload = null) {
    const err = new Error(message);
    err.status = status;
    err.payload = payload;
    return err;
  }

  function statusToUzbek(status) {
    if (status === "passed") return "o'tdi";
    if (status === "failed") return "o'tmadi";
    return "kutilmoqda";
  }

  function statusFromUzbekInput(value) {
    const v = cleanText(value).toLowerCase();
    if (!v) return "";
    if (v === "pending" || v === "kutilmoqda") return "pending";
    if (v === "passed" || v === "otdi" || v === "o'tdi" || v === "o‘tdi") return "passed";
    if (v === "failed" || v === "otmadi" || v === "o'tmadi" || v === "o‘tmadi") return "failed";
    return v;
  }

  function formatDateTime(dateValue) {
    if (!dateValue) return "-";
    const date = new Date(dateValue);
    if (Number.isNaN(date.getTime())) return String(dateValue);
    return date.toLocaleString("uz-UZ", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function enableLocalDemoMode() {
    if (usingLocalDemoApi) return;
    usingLocalDemoApi = true;
    if (localCloudEnabled) {
      state.backendPersistent = true;
      state.backendStorageMode = "demo-cloud";
    } else if (isProductionHost) {
      state.backendPersistent = false;
      state.backendStorageMode = "demo-memory";
    }
  }

  function requireLocalAdmin(token) {
    const value = cleanText(token);
    if (value.startsWith(LOCAL_ADMIN_TOKEN_PREFIX)) {
      return true;
    }
    if (usingLocalDemoApi && value) {
      return true;
    }
    throw createApiError(401, "Admin uchun ruxsat yo'q yoki sessiya tugagan.");
  }

  function requireLocalUser(token, db) {
    const prefix = "local-user:";
    if (token && token.startsWith(prefix)) {
      const id = token.slice(prefix.length);
      const user = db.users.find((item) => item.id === id);
      if (user) {
        return user;
      }
    }

    const cachedUserRaw = state.user || loadJson(K_USER);
    if (cachedUserRaw) {
      const cachedId = cleanText(cachedUserRaw.id);
      const cachedPhone = normalizePhone(cachedUserRaw.phone);
      const cachedNameKey = makeUserNameKey(cachedUserRaw.firstName, cachedUserRaw.lastName);
      const user = db.users.find((item) => {
        if (cachedId && item.id === cachedId) return true;
        if (cachedPhone && normalizePhone(item.phone) === cachedPhone) return true;
        return (cleanText(item.nameKey) || makeUserNameKey(item.firstName, item.lastName)) === cachedNameKey;
      });
      if (user) {
        const publicUser = getLocalPublicUser(user);
        state.user = publicUser;
        localStorage.setItem(K_USER, JSON.stringify(publicUser));
        localStorage.setItem(K_USER_TOKEN, `local-user:${user.id}`);
        return user;
      }
    }

    throw createApiError(401, "Ruxsat yo'q yoki sessiya muddati tugagan.");
  }

  async function apiLocal(path, { method = "GET", token = "", body = null } = {}) {
    enableLocalDemoMode();
    const normalizedMethod = String(method || "GET").toUpperCase();
    const parsed = new URL(path, "http://local.api");
    const pathname = parsed.pathname;
    const shouldForceLoad =
      normalizedMethod === "GET" ||
      pathname === "/auth/direct-register" ||
      pathname === "/auth/verify-code" ||
      pathname.startsWith("/admin/");
    await loadLocalDbFromCloud({ force: shouldForceLoad });
    const db = readLocalDb();

    if (pathname === "/auth/direct-register" && normalizedMethod === "POST") {
      const firstName = cleanText(body?.firstName);
      const lastName = cleanText(body?.lastName);
      const className = cleanText(body?.className);
      const phone = normalizePhone(body?.phone);

      if (!firstName || !lastName || !className || !phone) {
        throw createApiError(400, "Barcha maydonlar to'ldirilishi kerak");
      }
      if (firstName.length < 2 || lastName.length < 2) {
        throw createApiError(400, "Ism va familiya kamida 2 ta belgidan iborat bo'lishi kerak");
      }

      const user = upsertLocalUser(
        db,
        {
          firstName,
          lastName,
          className
        },
        phone
      );
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Ro'yxatdan o'tdingiz",
        token: `local-user:${user.id}`,
        user: getLocalPublicUser(user)
      };
    }

    if (pathname === "/auth/accounts" && normalizedMethod === "GET") {
      const accounts = db.users
        .slice()
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((user) => ({
          id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          className: user.className,
          phone: user.phone,
          status: user.status,
          statusNote: user.statusNote || "",
          createdAt: user.createdAt,
          updatedAt: user.updatedAt || user.createdAt
        }));
      return { success: true, accounts };
    }

    if (pathname === "/auth/login-existing" && normalizedMethod === "POST") {
      const userId = cleanText(body?.userId);
      if (!userId) {
        throw createApiError(400, "Foydalanuvchini tanlang");
      }
      const user = db.users.find((item) => item.id === userId);
      if (!user) {
        throw createApiError(404, "Akkaunt topilmadi yoki o'chirilgan");
      }
      return {
        success: true,
        token: `local-user:${user.id}`,
        user: getLocalPublicUser(user)
      };
    }

    if (pathname === "/auth/request-code" && normalizedMethod === "POST") {
      const firstName = cleanText(body?.firstName);
      const lastName = cleanText(body?.lastName);
      const className = cleanText(body?.className);
      const phone = normalizePhone(body?.phone);

      if (!firstName || !lastName || !className || !phone) {
        throw createApiError(400, "Barcha maydonlar to'ldirilishi kerak");
      }
      if (firstName.length < 2 || lastName.length < 2) {
        throw createApiError(400, "Ism va familiya kamida 2 ta belgidan iborat bo'lishi kerak");
      }

      const code = String(Math.floor(100000 + Math.random() * 900000));
      db.verificationCodes[phone] = {
        code,
        attemptsLeft: 5,
        expiresAt: Date.now() + 10 * 60 * 1000,
        registrationData: { firstName, lastName, className }
      };
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Kod yuborildi.",
        demoCode: code
      };
    }

    if (pathname === "/auth/verify-code" && normalizedMethod === "POST") {
      const phone = normalizePhone(body?.phone);
      const code = cleanText(body?.code).replace(/[^\d]/g, "");
      if (code.length !== 6) {
        throw createApiError(400, "6 xonali kodni kiriting");
      }

      const verification = db.verificationCodes[phone];
      if (!verification) {
        throw createApiError(400, "Kod topilmadi yoki muddati tugagan");
      }
      if (verification.expiresAt < Date.now()) {
        delete db.verificationCodes[phone];
        await writeLocalDbAndSyncNow(db);
        throw createApiError(400, "Kod muddati tugagan");
      }
      if (verification.code !== code) {
        verification.attemptsLeft -= 1;
        if (verification.attemptsLeft <= 0) {
          delete db.verificationCodes[phone];
          await writeLocalDbAndSyncNow(db);
          throw createApiError(400, "Kod noto'g'ri. Limit tugadi, qayta kod yuboring");
        }
        db.verificationCodes[phone] = verification;
        await writeLocalDbAndSyncNow(db);
        throw createApiError(400, `Kod noto'g'ri. Qolgan urinishlar: ${verification.attemptsLeft}`);
      }

      const user = upsertLocalUser(db, verification.registrationData, phone);

      delete db.verificationCodes[phone];
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Ro'yxatdan o'tdingiz",
        token: `local-user:${user.id}`,
        user: getLocalPublicUser(user)
      };
    }

    if (pathname === "/users/me" && normalizedMethod === "GET") {
      const user = requireLocalUser(token, db);
      const teamNotice = consumeUserTeamEvent(db, user.id);
      if (teamNotice) {
        await writeLocalDbAndSyncNow(db);
      }
      return { success: true, user: getLocalPublicUser(user), notice: teamNotice };
    }

    if (pathname === "/users/teams" && normalizedMethod === "GET") {
      const user = requireLocalUser(token, db);
      const teams = buildUserTeams(db, user.id);
      return { success: true, teams };
    }

    if (pathname === "/tests" && normalizedMethod === "GET") {
      requireLocalUser(token, db);
      const sections = buildLocalSectionsWithTests(db);
      return { success: true, sections };
    }

    const getTestMatch = pathname.match(/^\/tests\/([^/]+)$/);
    if (getTestMatch && normalizedMethod === "GET") {
      requireLocalUser(token, db);
      const testId = decodeURIComponent(getTestMatch[1]);
      const test = db.tests.find((item) => item.id === testId && item.isActive !== false);
      if (!test) throw createApiError(404, "Test topilmadi");
      return {
        success: true,
        test: {
          id: test.id,
          title: test.title,
          description: test.description,
          questions: test.questions.map((question) => ({
            id: question.id,
            text: question.text,
            options: {
              A: question.optionA,
              B: question.optionB,
              C: question.optionC,
              D: question.optionD
            }
          }))
        }
      };
    }

    const submitTestMatch = pathname.match(/^\/tests\/([^/]+)\/submit$/);
    if (submitTestMatch && normalizedMethod === "POST") {
      const user = requireLocalUser(token, db);
      const testId = decodeURIComponent(submitTestMatch[1]);
      const test = db.tests.find((item) => item.id === testId && item.isActive !== false);
      if (!test) throw createApiError(404, "Test topilmadi");

      const answers = body?.answers;
      if (!answers || typeof answers !== "object") {
        throw createApiError(400, "Javoblar yuborilmadi");
      }

      let correctCount = 0;
      const totalQuestions = test.questions.length;
      const normalizedAnswers = {};
      const questionSnapshot = [];
      test.questions.forEach((question) => {
        const answer = cleanText(answers[question.id]).toUpperCase();
        normalizedAnswers[question.id] = answer;
        const isCorrect = ["A", "B", "C", "D"].includes(answer) && answer === question.correctAnswer;
        if (isCorrect) {
          correctCount += 1;
        }
        questionSnapshot.push({
          id: question.id,
          text: question.text,
          options: {
            A: question.optionA,
            B: question.optionB,
            C: question.optionC,
            D: question.optionD
          },
          correctAnswer: question.correctAnswer,
          userAnswer: answer || "",
          isCorrect
        });
      });

      const scorePercent = totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 100) : 0;
      user.status = "pending";
      user.statusNote = "";
      user.updatedAt = new Date().toISOString();

      db.testAttempts.push({
        id: makeId(),
        userId: user.id,
        testId,
        answers: normalizedAnswers,
        questionSnapshot,
        correctCount,
        totalQuestions,
        scorePercent,
        passed: scorePercent === 100,
        reviewStatus: "pending",
        reviewNote: "",
        reviewedAt: null,
        createdAt: new Date().toISOString()
      });

      await writeLocalDbAndSyncNow(db);
      return {
        success: true,
        message: "Javoblaringiz yuborildi. Natija admin tomonidan tekshiriladi.",
        result: { correctCount, totalQuestions, scorePercent, passed: null }
      };
    }

    if (pathname === "/admin/login" && normalizedMethod === "POST") {
      const password = cleanText(body?.password);
      if (!password) {
        throw createApiError(400, "Parol majburiy");
      }

      const passwordHash = await sha256Hex(password);
      if (passwordHash !== LOCAL_ADMIN_PASSWORD_HASH) {
        throw createApiError(401, "Parol noto'g'ri");
      }

      return {
        success: true,
        token: `${LOCAL_ADMIN_TOKEN_PREFIX}${Date.now()}`,
        admin: {
          id: "local-admin",
          username: "admin"
        }
      };
    }

    if (pathname === "/admin/users" && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const search = cleanText(parsed.searchParams.get("search")).toLowerCase();
      const users = db.users
        .filter((user) => {
          if (!search) return true;
          return (
            user.firstName.toLowerCase().includes(search) ||
            user.lastName.toLowerCase().includes(search) ||
            user.className.toLowerCase().includes(search) ||
            user.phone.toLowerCase().includes(search) ||
            cleanText(user.statusNote).toLowerCase().includes(search)
          );
        })
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((user) => ({
          _id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          className: user.className,
          phone: user.phone,
          status: user.status,
          statusNote: user.statusNote || "",
          createdAt: user.createdAt
        }));
      return { success: true, users };
    }

    if (pathname === "/admin/attempts" && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const search = cleanText(parsed.searchParams.get("search")).toLowerCase();
      const attempts = db.testAttempts
        .map((attempt) => {
          const user = db.users.find((item) => item.id === attempt.userId) || null;
          const test = db.tests.find((item) => item.id === attempt.testId) || null;
          const section = test ? getLocalSectionById(db, test.sectionId) : null;
          return {
            id: attempt.id,
            userId: attempt.userId,
            userName: user ? `${user.firstName} ${user.lastName}`.trim() : "Noma'lum foydalanuvchi",
            userClassName: user?.className || "-",
            userPhone: user?.phone || "-",
            userStatus: user?.status || "pending",
            userStatusNote: user?.statusNote || "",
            testId: attempt.testId,
            testTitle: test?.title || "O'chirilgan test",
            sectionName: section?.name || "Bo'limsiz",
            correctCount: Number(attempt.correctCount || 0),
            totalQuestions: Number(attempt.totalQuestions || 0),
            scorePercent: Number(attempt.scorePercent || 0),
            submittedAt: attempt.createdAt,
            reviewStatus: cleanText(attempt.reviewStatus) || "pending",
            reviewNote: cleanText(attempt.reviewNote),
            reviewedAt: attempt.reviewedAt || null
          };
        })
        .filter((item) => {
          if (!search) return true;
          return (
            item.userName.toLowerCase().includes(search) ||
            item.userClassName.toLowerCase().includes(search) ||
            item.userPhone.toLowerCase().includes(search) ||
            item.testTitle.toLowerCase().includes(search) ||
            item.sectionName.toLowerCase().includes(search)
          );
        })
        .sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
      return { success: true, attempts };
    }

    const adminAttemptDetailMatch = pathname.match(/^\/admin\/attempts\/([^/]+)\/detail$/);
    if (adminAttemptDetailMatch && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const attemptId = decodeURIComponent(adminAttemptDetailMatch[1]);
      const attempt = db.testAttempts.find((item) => item.id === attemptId);
      if (!attempt) {
        throw createApiError(404, "Test natijasi topilmadi");
      }
      const user = db.users.find((item) => item.id === attempt.userId) || null;
      const test = db.tests.find((item) => item.id === attempt.testId) || null;
      const rows =
        Array.isArray(attempt.questionSnapshot) && attempt.questionSnapshot.length > 0
          ? attempt.questionSnapshot
          : (test?.questions || []).map((question) => {
            const answer = cleanText(attempt?.answers?.[question.id]).toUpperCase();
            const isCorrect = answer && answer === question.correctAnswer;
            return {
              id: question.id,
              text: question.text,
              options: {
                A: question.optionA,
                B: question.optionB,
                C: question.optionC,
                D: question.optionD
              },
              correctAnswer: question.correctAnswer,
              userAnswer: answer,
              isCorrect
            };
          });
      return {
        success: true,
        detail: {
          attemptId: attempt.id,
          user: user
            ? {
              id: user.id,
              firstName: user.firstName,
              lastName: user.lastName,
              className: user.className,
              phone: user.phone
            }
            : null,
          test: {
            id: attempt.testId,
            title: test?.title || "O'chirilgan test"
          },
          submittedAt: attempt.createdAt,
          rows
        }
      };
    }

    const adminAttemptReviewMatch = pathname.match(/^\/admin\/attempts\/([^/]+)\/review$/);
    if (adminAttemptReviewMatch && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const attemptId = decodeURIComponent(adminAttemptReviewMatch[1]);
      const attempt = db.testAttempts.find((item) => item.id === attemptId);
      if (!attempt) {
        throw createApiError(404, "Test natijasi topilmadi");
      }

      const status = cleanText(body?.status).toLowerCase();
      const note = cleanText(body?.note);
      if (!["pending", "passed", "failed"].includes(status)) {
        throw createApiError(400, "Holat noto'g'ri");
      }
      if (status === "failed" && !note) {
        throw createApiError(400, "O'tmadi holati uchun izoh yozing");
      }

      attempt.reviewStatus = status;
      attempt.reviewNote = status === "failed" ? note : "";
      attempt.reviewedAt = new Date().toISOString();
      attempt.reviewedBy = "admin-local";

      const user = db.users.find((item) => item.id === attempt.userId);
      if (user) {
        user.status = status;
        user.statusNote = attempt.reviewNote;
        user.updatedAt = new Date().toISOString();
      }

      await writeLocalDbAndSyncNow(db);
      return {
        success: true,
        message: "Natija saqlandi",
        attempt: {
          id: attempt.id,
          reviewStatus: attempt.reviewStatus,
          reviewNote: attempt.reviewNote,
          reviewedAt: attempt.reviewedAt
        }
      };
    }

    if (pathname === "/admin/sections" && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const sections = buildLocalSectionsWithTests(db).map((section) => ({
        id: section.id,
        name: section.name,
        description: section.description,
        testCount: section.testCount,
        createdAt: section.createdAt
      }));
      return { success: true, sections };
    }

    if (pathname === "/admin/sections" && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const name = cleanText(body?.name);
      const description = cleanText(body?.description);
      if (!name) {
        throw createApiError(400, "Bo'lim nomi majburiy");
      }
      const duplicate = db.sections.find(
        (section) => section.name.toLowerCase() === name.toLowerCase()
      );
      if (duplicate) {
        throw createApiError(400, "Bu bo'lim nomi allaqachon mavjud");
      }

      const section = {
        id: makeId(),
        name,
        description,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      db.sections.push(section);
      await writeLocalDbAndSyncNow(db);
      return {
        success: true,
        message: "Bo'lim yaratildi",
        section: {
          ...buildLocalSectionPayload(section),
          testCount: 0
        }
      };
    }

    const adminSectionTestsMatch = pathname.match(/^\/admin\/sections\/([^/]+)\/tests$/);
    if (adminSectionTestsMatch && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const sectionId = decodeURIComponent(adminSectionTestsMatch[1]);
      const section = getLocalSectionById(db, sectionId);
      if (!section) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      const tests = db.tests
        .filter((test) => test.sectionId === sectionId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((test) => ({
          ...buildLocalTestPayload(test),
          questions: test.questions.map((question) => ({
            id: question.id,
            text: question.text,
            optionA: question.optionA,
            optionB: question.optionB,
            optionC: question.optionC,
            optionD: question.optionD,
            correctAnswer: question.correctAnswer
          }))
        }));
      return {
        success: true,
        section: buildLocalSectionPayload(section),
        tests
      };
    }

    const prepareQuestionsFromBody = (payload) => {
      if (Array.isArray(payload?.questions) && payload.questions.length > 0) {
        return payload.questions.map((question, index) => {
          const text = cleanText(question?.text);
          const optionA = cleanText(question?.optionA);
          const optionB = cleanText(question?.optionB);
          const optionC = cleanText(question?.optionC);
          const optionD = cleanText(question?.optionD);
          const correctAnswer = cleanText(question?.correctAnswer).toUpperCase();
          if (!text || !optionA || !optionB || !optionC || !optionD) {
            throw createApiError(400, `${index + 1}-savol maydonlari to'liq emas`);
          }
          if (!["A", "B", "C", "D"].includes(correctAnswer)) {
            throw createApiError(400, `${index + 1}-savol uchun to'g'ri javob noto'g'ri`);
          }
          return {
            id: makeId(),
            text,
            optionA,
            optionB,
            optionC,
            optionD,
            correctAnswer
          };
        });
      }

      const text = cleanText(payload?.questionText || payload?.text);
      const optionA = cleanText(payload?.optionA);
      const optionB = cleanText(payload?.optionB);
      const optionC = cleanText(payload?.optionC);
      const optionD = cleanText(payload?.optionD || payload?.optionE);
      const correctAnswer = cleanText(payload?.correctAnswer).toUpperCase();
      if (!text || !optionA || !optionB || !optionC || !optionD) {
        throw createApiError(400, "Savol va variantlar to'liq kiritilishi kerak");
      }
      if (!["A", "B", "C", "D"].includes(correctAnswer)) {
        throw createApiError(400, "To'g'ri javob noto'g'ri tanlangan");
      }
      return [
        {
          id: makeId(),
          text,
          optionA,
          optionB,
          optionC,
          optionD,
          correctAnswer
        }
      ];
    };

    if (adminSectionTestsMatch && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const sectionId = decodeURIComponent(adminSectionTestsMatch[1]);
      const section = getLocalSectionById(db, sectionId);
      if (!section) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      const existingInSection = db.tests.filter(
        (test) => test.sectionId === sectionId && test.isActive !== false
      ).length;
      if (existingInSection >= 7) {
        throw createApiError(400, "Bu bo'limda 7 tadan ortiq test bo'lishi mumkin emas");
      }

      const title = cleanText(body?.title) || `${section.name} testi ${existingInSection + 1}`;
      const description = cleanText(body?.description);
      const questions = prepareQuestionsFromBody(body);

      const test = {
        id: makeId(),
        sectionId,
        title,
        description,
        isActive: true,
        createdBy: "admin-local",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        questions
      };
      db.tests.push(test);
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Test saqlandi",
        test: {
          ...buildLocalTestPayload(test),
          sectionId
        }
      };
    }

    const adminSectionMatch = pathname.match(/^\/admin\/sections\/([^/]+)$/);
    if (adminSectionMatch && normalizedMethod === "PUT") {
      requireLocalAdmin(token);
      const sectionId = decodeURIComponent(adminSectionMatch[1]);
      const section = getLocalSectionById(db, sectionId);
      if (!section) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      const nextName = cleanText(body?.name) || section.name;
      const nextDescription = cleanText(body?.description);
      if (!nextName) {
        throw createApiError(400, "Bo'lim nomi majburiy");
      }
      const duplicate = db.sections.find(
        (item) => item.id !== sectionId && item.name.toLowerCase() === nextName.toLowerCase()
      );
      if (duplicate) {
        throw createApiError(400, "Bu bo'lim nomi allaqachon mavjud");
      }

      section.name = nextName;
      section.description = nextDescription;
      section.updatedAt = new Date().toISOString();
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Bo'lim yangilandi",
        section: {
          ...buildLocalSectionPayload(section),
          testCount: db.tests.filter((test) => test.sectionId === sectionId).length
        }
      };
    }

    if (adminSectionMatch && normalizedMethod === "DELETE") {
      requireLocalAdmin(token);
      const sectionId = decodeURIComponent(adminSectionMatch[1]);
      const sectionIndex = db.sections.findIndex((item) => item.id === sectionId);
      if (sectionIndex === -1) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      const removedTestIds = db.tests
        .filter((test) => test.sectionId === sectionId)
        .map((test) => test.id);
      db.sections.splice(sectionIndex, 1);
      db.tests = db.tests.filter((test) => test.sectionId !== sectionId);
      addTombstone(db, "deletedSections", sectionId);
      for (const testId of removedTestIds) {
        addTombstone(db, "deletedTests", testId);
      }
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Bo'lim o'chirildi" };
    }

    const adminUserMatch = pathname.match(/^\/admin\/users\/([^/]+)$/);
    if (adminUserMatch && normalizedMethod === "PUT") {
      requireLocalAdmin(token);
      const id = decodeURIComponent(adminUserMatch[1]);
      const user = db.users.find((item) => item.id === id);
      if (!user) throw createApiError(404, "Foydalanuvchi topilmadi");

      if (Object.prototype.hasOwnProperty.call(body || {}, "firstName")) {
        user.firstName = cleanText(body.firstName);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, "lastName")) {
        user.lastName = cleanText(body.lastName);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, "className")) {
        user.className = cleanText(body.className);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, "status")) {
        user.status = cleanText(body.status);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, "statusNote")) {
        user.statusNote = cleanText(body.statusNote);
      }

      if (!["pending", "passed", "failed"].includes(user.status)) {
        throw createApiError(400, "Status noto'g'ri");
      }
      if (user.status === "failed" && !cleanText(user.statusNote)) {
        throw createApiError(400, "O'tmadi holati uchun izoh kiriting");
      }
      if (user.status !== "failed") {
        user.statusNote = "";
      }
      if (user.firstName.length < 2) {
        throw createApiError(400, "Ism kamida 2 ta belgi bo'lishi kerak");
      }
      if (user.lastName.length < 2) {
        throw createApiError(400, "Familiya kamida 2 ta belgi bo'lishi kerak");
      }
      const nextNameKey = makeUserNameKey(user.firstName, user.lastName);
      const duplicateName = db.users.find(
        (item) =>
          item.id !== user.id &&
          (cleanText(item.nameKey) || makeUserNameKey(item.firstName, item.lastName)) === nextNameKey
      );
      if (duplicateName) {
        throw createApiError(400, "Bu ism va familiya allaqachon band");
      }

      user.nameKey = nextNameKey;
      user.updatedAt = new Date().toISOString();
      await writeLocalDbAndSyncNow(db);
      return {
        success: true,
        message: "Foydalanuvchi yangilandi",
        user: {
          _id: user.id,
          firstName: user.firstName,
          lastName: user.lastName,
          className: user.className,
          phone: user.phone,
          status: user.status,
          statusNote: user.statusNote || ""
        }
      };
    }

    if (adminUserMatch && normalizedMethod === "DELETE") {
      requireLocalAdmin(token);
      const id = decodeURIComponent(adminUserMatch[1]);
      const index = db.users.findIndex((item) => item.id === id);
      if (index === -1) throw createApiError(404, "Foydalanuvchi topilmadi");

      db.users.splice(index, 1);
      db.testAttempts = db.testAttempts.filter((attempt) => attempt.userId !== id);
      db.teams = db.teams.map((team) => ({
        ...team,
        members: (team.members || []).filter((memberId) => memberId !== id)
      }));
      addTombstone(db, "deletedUsers", id);
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Foydalanuvchi o'chirildi" };
    }

    if (pathname === "/admin/teams" && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const teams = db.teams
        .slice()
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((team) => buildTeamPayload(team, db));
      return { success: true, teams };
    }

    if (pathname === "/admin/teams" && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const name = cleanText(body?.name);
      const description = cleanText(body?.description);
      if (!name) {
        throw createApiError(400, "Jamoa nomi majburiy");
      }
      const duplicate = db.teams.find((team) => cleanText(team.name).toLowerCase() === name.toLowerCase());
      if (duplicate) {
        throw createApiError(400, "Bu jamoa nomi allaqachon mavjud");
      }
      const team = {
        id: makeId(),
        name,
        description,
        members: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      db.teams.push(team);
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Jamoa yaratildi", team: buildTeamPayload(team, db) };
    }

    const adminTeamMatch = pathname.match(/^\/admin\/teams\/([^/]+)$/);
    if (adminTeamMatch && normalizedMethod === "PUT") {
      requireLocalAdmin(token);
      const teamId = decodeURIComponent(adminTeamMatch[1]);
      const team = db.teams.find((item) => item.id === teamId);
      if (!team) throw createApiError(404, "Jamoa topilmadi");

      const nextName = cleanText(body?.name) || team.name;
      const nextDescription = cleanText(body?.description);
      const duplicate = db.teams.find(
        (item) => item.id !== teamId && cleanText(item.name).toLowerCase() === nextName.toLowerCase()
      );
      if (duplicate) {
        throw createApiError(400, "Bu jamoa nomi allaqachon mavjud");
      }
      team.name = nextName;
      team.description = nextDescription;
      team.updatedAt = new Date().toISOString();
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Jamoa yangilandi", team: buildTeamPayload(team, db) };
    }

    if (adminTeamMatch && normalizedMethod === "DELETE") {
      requireLocalAdmin(token);
      const teamId = decodeURIComponent(adminTeamMatch[1]);
      const index = db.teams.findIndex((item) => item.id === teamId);
      if (index === -1) throw createApiError(404, "Jamoa topilmadi");
      const removedTeam = db.teams[index];
      db.teams.splice(index, 1);
      addTombstone(db, "deletedTeams", teamId);
      pushTeamRemovalEvent(db, removedTeam, removedTeam.members || []);
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Jamoa o'chirildi" };
    }

    const adminTeamMembersMatch = pathname.match(/^\/admin\/teams\/([^/]+)\/members$/);
    if (adminTeamMembersMatch && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const teamId = decodeURIComponent(adminTeamMembersMatch[1]);
      const team = db.teams.find((item) => item.id === teamId);
      if (!team) throw createApiError(404, "Jamoa topilmadi");
      const userId = cleanText(body?.userId);
      if (!userId) throw createApiError(400, "Foydalanuvchini tanlang");
      const user = db.users.find((item) => item.id === userId);
      if (!user) throw createApiError(404, "Foydalanuvchi topilmadi");
      if (!Array.isArray(team.members)) team.members = [];
      if (!team.members.includes(userId)) {
        team.members.push(userId);
        team.updatedAt = new Date().toISOString();
      }
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "A'zo qo'shildi", team: buildTeamPayload(team, db) };
    }

    const adminTeamMemberDeleteMatch = pathname.match(/^\/admin\/teams\/([^/]+)\/members\/([^/]+)$/);
    if (adminTeamMemberDeleteMatch && normalizedMethod === "DELETE") {
      requireLocalAdmin(token);
      const teamId = decodeURIComponent(adminTeamMemberDeleteMatch[1]);
      const userId = decodeURIComponent(adminTeamMemberDeleteMatch[2]);
      const team = db.teams.find((item) => item.id === teamId);
      if (!team) throw createApiError(404, "Jamoa topilmadi");
      team.members = (team.members || []).filter((memberId) => memberId !== userId);
      team.updatedAt = new Date().toISOString();
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "A'zo olib tashlandi", team: buildTeamPayload(team, db) };
    }

    if (pathname === "/admin/tests" && normalizedMethod === "GET") {
      requireLocalAdmin(token);
      const tests = db.tests
        .slice()
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((test) => ({
          ...buildLocalTestPayload(test),
          sectionId: test.sectionId,
          sectionName: getLocalSectionById(db, test.sectionId)?.name || "Bo'limsiz"
        }));
      return { success: true, tests };
    }

    if (pathname === "/admin/tests" && normalizedMethod === "POST") {
      requireLocalAdmin(token);
      const title = cleanText(body?.title);
      const description = cleanText(body?.description);
      let sectionId = cleanText(body?.sectionId);
      if (!sectionId) {
        const fallbackSection =
          db.sections[0] ||
          (() => {
            const created = {
              id: makeId(),
              name: "Umumiy bo'lim",
              description: "",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            };
            db.sections.push(created);
            return created;
          })();
        sectionId = fallbackSection.id;
      }
      const section = getLocalSectionById(db, sectionId);
      if (!section) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      const inSection = db.tests.filter(
        (test) => test.sectionId === sectionId && test.isActive !== false
      ).length;
      if (inSection >= 7) {
        throw createApiError(400, "Bu bo'limda 7 tadan ortiq test bo'lishi mumkin emas");
      }

      if (!title) throw createApiError(400, "Test nomi majburiy");
      const preparedQuestions = prepareQuestionsFromBody(body);

      const test = {
        id: makeId(),
        sectionId,
        title,
        description,
        isActive: true,
        createdBy: "admin-local",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        questions: preparedQuestions
      };
      db.tests.push(test);
      await writeLocalDbAndSyncNow(db);
      return {
        success: true,
        message: "Test saqlandi",
        test: {
          ...buildLocalTestPayload(test),
          sectionId
        }
      };
    }

    const adminTestMatch = pathname.match(/^\/admin\/tests\/([^/]+)$/);
    if (adminTestMatch && normalizedMethod === "PUT") {
      requireLocalAdmin(token);
      const testId = decodeURIComponent(adminTestMatch[1]);
      const test = db.tests.find((item) => item.id === testId);
      if (!test) {
        throw createApiError(404, "Test topilmadi");
      }

      const nextTitle = cleanText(body?.title) || test.title;
      const nextDescription = cleanText(body?.description);
      const nextSectionId = cleanText(body?.sectionId) || test.sectionId;
      const section = getLocalSectionById(db, nextSectionId);
      if (!section) {
        throw createApiError(404, "Bo'lim topilmadi");
      }

      if (nextSectionId !== test.sectionId) {
        const inSection = db.tests.filter(
          (item) => item.sectionId === nextSectionId && item.id !== test.id && item.isActive !== false
        ).length;
        if (inSection >= 7) {
          throw createApiError(400, "Bu bo'limda 7 tadan ortiq test bo'lishi mumkin emas");
        }
      }

      const bodyHasQuestionPayload =
        Object.prototype.hasOwnProperty.call(body || {}, "questionText") ||
        Object.prototype.hasOwnProperty.call(body || {}, "optionA") ||
        Object.prototype.hasOwnProperty.call(body || {}, "correctAnswer") ||
        Array.isArray(body?.questions);

      if (bodyHasQuestionPayload) {
        const temp = {
          ...body,
          questions: Array.isArray(body?.questions)
            ? body.questions
            : [
              {
                text: body?.questionText,
                optionA: body?.optionA,
                optionB: body?.optionB,
                optionC: body?.optionC,
                optionD: body?.optionD || body?.optionE,
                correctAnswer: body?.correctAnswer
              }
            ]
        };
        const validated = temp.questions.map((question, index) => {
          const text = cleanText(question?.text);
          const optionA = cleanText(question?.optionA);
          const optionB = cleanText(question?.optionB);
          const optionC = cleanText(question?.optionC);
          const optionD = cleanText(question?.optionD);
          const correctAnswer = cleanText(question?.correctAnswer).toUpperCase();
          if (!text || !optionA || !optionB || !optionC || !optionD) {
            throw createApiError(400, `${index + 1}-savol maydonlari to'liq emas`);
          }
          if (!["A", "B", "C", "D"].includes(correctAnswer)) {
            throw createApiError(400, `${index + 1}-savol uchun to'g'ri javob noto'g'ri`);
          }
          return {
            id: question?.id || makeId(),
            text,
            optionA,
            optionB,
            optionC,
            optionD,
            correctAnswer
          };
        });
        test.questions = validated;
      }

      test.title = nextTitle;
      test.description = nextDescription;
      test.sectionId = nextSectionId;
      test.updatedAt = new Date().toISOString();
      await writeLocalDbAndSyncNow(db);

      return {
        success: true,
        message: "Test yangilandi",
        test: {
          ...buildLocalTestPayload(test),
          sectionId: test.sectionId
        }
      };
    }

    if (adminTestMatch && normalizedMethod === "DELETE") {
      requireLocalAdmin(token);
      const testId = decodeURIComponent(adminTestMatch[1]);
      const index = db.tests.findIndex((item) => item.id === testId);
      if (index === -1) {
        throw createApiError(404, "Test topilmadi");
      }

      db.tests.splice(index, 1);
      addTombstone(db, "deletedTests", testId);
      await writeLocalDbAndSyncNow(db);
      return { success: true, message: "Test o'chirildi" };
    }

    throw createApiError(404, "So'rov manzili topilmadi");
  }

  async function api(path, { method = "GET", token = "", body = null } = {}) {
    const isDirectRegisterPath = path === "/auth/direct-register";
    const isAdminPath = String(path || "").startsWith("/admin");
    const canUseLocalFallback = true;

    if (usingLocalDemoApi && canUseLocalFallback) {
      return apiLocal(path, { method, token, body });
    }

    const requestCandidates = API_BASES.map((base) => ({
      base,
      url: `${base}${path}`,
      mode: "path"
    }));

    if (isProductionHost && sameOriginApiBase) {
      requestCandidates.push({
        base: sameOriginApiBase,
        url: `${window.location.origin}/api/entry?__path=${encodeURIComponent(String(path || ""))}`,
        mode: "query-entry"
      });
      requestCandidates.push({
        base: sameOriginApiBase,
        url: `${window.location.origin}/api?__path=${encodeURIComponent(String(path || ""))}`,
        mode: "query"
      });
      requestCandidates.push({
        base: sameOriginApiBase,
        url: `${window.location.origin}/api/index?__path=${encodeURIComponent(String(path || ""))}`,
        mode: "query-index"
      });
    }

    let res;
    let responseBase = "";
    try {
      let lastNetworkError = null;
      let response = null;
      let firstHttpResponse = null;
      let firstHttpBase = "";
      let shouldClearStoredOverride = false;
      const networkDiagnostics = [];

      for (let i = 0; i < requestCandidates.length; i += 1) {
        const candidate = requestCandidates[i];
        const base = candidate.base;
        try {
          const controller =
            typeof AbortController === "function" ? new AbortController() : null;
          const timeoutId = controller ? setTimeout(() => controller.abort(), 12000) : null;
          let current;
          try {
            current = await fetch(candidate.url, {
              method,
              headers: {
                "Content-Type": "application/json",
                ...(token ? { Authorization: `Bearer ${token}` } : {})
              },
              body: body ? JSON.stringify(body) : undefined,
              signal: controller ? controller.signal : undefined
            });
          } finally {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
          }

          const contentType = String(current.headers.get("content-type") || "").toLowerCase();
          const isJsonResponse = contentType.includes("application/json");
          networkDiagnostics.push({
            base,
            url: candidate.url,
            mode: candidate.mode,
            type: "http",
            status: current.status,
            contentType
          });

          if (
            isStorageOverrideBase(base) &&
            (current.status === 404 || current.status === 405 || !isJsonResponse)
          ) {
            shouldClearStoredOverride = true;
          }

          if (!firstHttpResponse) {
            firstHttpResponse = current;
            firstHttpBase = base;
          }
          const shouldTryNext =
            i < requestCandidates.length - 1 &&
            (current.status === 404 ||
              current.status === 405 ||
              current.status === 301 ||
              current.status === 302 ||
              current.status === 307 ||
              current.status === 308 ||
              !isJsonResponse);

          if (shouldTryNext) {
            continue;
          }

          response = current;
          activeApiBase = base;
          responseBase = base;
          break;
        } catch (error) {
          lastNetworkError = error;
          networkDiagnostics.push({
            base,
            url: candidate.url,
            mode: candidate.mode,
            type: "network",
            errorName: error?.name || "Error",
            errorMessage: String(error?.message || "")
          });
          if (isStorageOverrideBase(base)) {
            shouldClearStoredOverride = true;
          }
        }
      }

      if (!response) {
        if (firstHttpResponse) {
          response = firstHttpResponse;
          activeApiBase = firstHttpBase || activeApiBase;
          responseBase = firstHttpBase || responseBase;
        } else {
          if (shouldClearStoredOverride) {
            clearStoredApiOverride("network-failure");
          }
          console.warn("[API] Network-level reject", {
            path,
            method,
            activeApiBase,
            diagnostics: networkDiagnostics
          });
          throw lastNetworkError || new Error("Tarmoq xatoligi");
        }
      }

      res = response;
    } catch (networkError) {
      if (canUseLocalFallback) {
        return apiLocal(path, { method, token, body });
      }

      const rawErrorText = String(networkError?.message || "").toLowerCase();
      const isTimeout =
        networkError?.name === "AbortError" ||
        rawErrorText.includes("timeout") ||
        rawErrorText.includes("vaqt");
      const isOffline =
        typeof navigator !== "undefined" &&
        Object.prototype.hasOwnProperty.call(navigator, "onLine") &&
        navigator.onLine === false;
      const mixedContentRisk =
        window.location.protocol === "https:" &&
        requestCandidates.some((candidate) =>
          String(candidate.base || "").startsWith("http://")
        );
      const usedStorageOverride = requestCandidates.some((candidate) =>
        isStorageOverrideBase(candidate.base)
      );

      if (usedStorageOverride) {
        clearStoredApiOverride("network-reject");
      }

      let networkMessage = "Backendga ulanib bo'lmadi. Vercel'da API funksiyalar deploy bo'lganini tekshiring.";
      if (isTimeout) {
        networkMessage = "So'rov vaqti tugadi. Qayta urinib ko'ring.";
      } else if (isOffline) {
        networkMessage = "Internet ulanmagan. Internetni yoqib qayta urinib ko'ring.";
      } else if (usedStorageOverride) {
        networkMessage = "API override noto'g'ri bo'lishi mumkin. Sozlamani yangilab qayta urinib ko'ring.";
      } else if (mixedContentRisk) {
        networkMessage =
          "Brauzer xavfsizlik cheklovi sabab so'rov bloklandi. HTTPS backenddan foydalaning.";
      } else if (isDirectRegisterPath) {
        networkMessage =
          "Ro'yxatdan o'tishda backendga ulanib bo'lmadi. Internet yoki webview cheklovini tekshiring.";
      } else if (isAdminPath) {
        networkMessage =
          "Admin backendiga ulanib bo'lmadi. API deployi va backend sozlamalarini tekshiring.";
      }

      const err = new Error(networkMessage);
      err.status = isTimeout ? 408 : 503;
      console.warn("[API] Request failed before HTTP response", {
        path,
        method,
        activeApiBase,
        isTimeout,
        isOffline,
        mixedContentRisk,
        usedStorageOverride,
        errorName: networkError?.name || "Error",
        errorMessage: String(networkError?.message || "")
      });
      throw err;
    }

    let payload = null;
    let rawText = "";
    const responseType = String(res.headers.get("content-type") || "").toLowerCase();
    const isJson = responseType.includes("application/json");
    if (isJson) {
      try {
        payload = await res.json();
      } catch (_e) {
        payload = null;
      }
    } else {
      try {
        rawText = (await res.text()) || "";
      } catch (_e) {
        rawText = "";
      }
    }

    if (!res.ok || (payload && payload.success === false)) {
      if (canUseLocalFallback) {
        return apiLocal(path, { method, token, body });
      }

      if (
        isStorageOverrideBase(responseBase || activeApiBase) &&
        (
          res.status === 404 ||
          res.status === 405 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504
        )
      ) {
        clearStoredApiOverride(`http-${res.status}`);
      }

      let message = payload?.message || rawText.trim();

      if (isDirectRegisterPath && (res.status === 404 || res.status === 405)) {
        message = "Backend API topilmadi. Vercel'da API funksiyalar deploy bo'lganini tekshiring.";
      } else if (
        isDirectRegisterPath &&
        (res.status === 502 || res.status === 503 || res.status === 504 || res.status >= 500)
      ) {
        message = "Backend ishlamayapti, keyinroq qayta urinib ko'ring.";
      }

      if (!message) {
        if (res.status === 404) {
          message = "So'rov manzili topilmadi. Backend manzilini tekshiring.";
        } else if (res.status === 405) {
          message = "API endpoint mos emas (405). Backend URL to'g'ri emas bo'lishi mumkin.";
        } else if (res.status === 408) {
          message = "So'rov vaqti tugadi. Internet yoki backend holatini tekshiring.";
        } else if (res.status === 422) {
          message = "Yuborilgan ma'lumotlar backend tomonidan qabul qilinmadi (422).";
        } else if (res.status === 429) {
          message = "Juda ko'p urinish bo'ldi. Birozdan keyin qayta urinib ko'ring.";
        } else if (res.status === 403) {
          message = "Ushbu amal uchun ruxsat yo'q.";
        } else if (res.status === 502 || res.status === 503 || res.status === 504) {
          message = "Backend vaqtincha mavjud emas. Bir ozdan keyin qayta urinib ko'ring.";
        } else if (res.status >= 500) {
          message = "Server ichki xatoligi. Keyinroq qayta urinib ko'ring.";
        } else if (res.status === 401) {
          message = "Ruxsat yo'q yoki sessiya muddati tugagan.";
        } else if (res.status === 400) {
          message = "So'rov ma'lumotlari noto'g'ri yuborildi.";
        } else {
          message = `Noma'lum javob qaytdi (HTTP ${res.status}). API: ${activeApiBase || "aniqlanmadi"}`;
        }
      }

      const err = new Error(message);
      err.status = res.status;
      err.payload = payload;
      console.warn("[API] HTTP error response", {
        path,
        method,
        status: res.status,
        base: responseBase || activeApiBase,
        message
      });
      throw err;
    }

    if (!isJson) {
      if (canUseLocalFallback) {
        return apiLocal(path, { method, token, body });
      }
      const err = new Error(
        path === "/auth/direct-register"
          ? "Backend API topilmadi. Vercel'da API funksiyalar deploy bo'lganini tekshiring."
          : "Server noto'g'ri javob qaytardi. Backend manzilini tekshiring."
      );
      err.status = 502;
      if (isStorageOverrideBase(responseBase || activeApiBase)) {
        clearStoredApiOverride("non-json-response");
      }
      throw err;
    }

    persistWorkingApiBase(responseBase || activeApiBase);
    return payload;
  }

  function route() {
    const hash = window.location.hash || "#register";
    if (hash.startsWith("#test/")) return { page: "test", id: hash.slice(6) };
    if (hash === "#profile") return { page: "profile" };
    if (hash === "#admin-login") return { page: "admin-login" };
    if (hash === "#admin") return { page: "admin" };
    return { page: "register" };
  }

  function warmupBackend() {
    if (!isHttpOrigin || !sameOriginApiBase) {
      return;
    }

    fetch(`${sameOriginApiBase}/health`, {
      method: "GET",
      cache: "no-store"
    })
      .then(async (response) => {
        if (!response.ok) {
          if (localCloudEnabled) {
            state.backendPersistent = true;
            state.backendStorageMode = "demo-cloud";
          }
          return;
        }
        const payload = await response.json().catch(() => null);
        if (!payload || typeof payload !== "object") {
          return;
        }
        state.backendPersistent = payload.persistent === true;
        state.backendStorageMode = cleanText(payload.storageMode);
        if (isProductionHost && state.backendPersistent === false) {
          toast(
            "error",
            "Server demo-memory rejimda. Umumiy ma'lumotlar qurilmalar orasida saqlanmaydi."
          );
        }
      })
      .catch(() => {
        if (localCloudEnabled) {
          state.backendPersistent = true;
          state.backendStorageMode = "demo-cloud";
        }
      });
  }

  function statusHtml(status, adminMode = false) {
    if (status === "passed") return `<span class="status status-pass">${adminMode ? "O'tdi" : "Testdan o'tgan"}</span>`;
    if (status === "failed") return `<span class="status status-fail">${adminMode ? "O'tmadi" : "Testdan o'tmagan"}</span>`;
    return '<span class="status status-pending">Kutilmoqda</span>';
  }

  function setLoading(v) {
    state.loading = v;
    renderTopbar();
  }

  function renderTopbar() {
    const r = route();
    const hasAdmin = Boolean(getAdminToken());
    const hasSession = Boolean(getUserToken() || getAdminToken());
    const items = [];

    if (r.page !== "admin-login") {
      items.push(
        '<button class="btn btn-outline btn-icon" id="manualRefresh" title="Yangilash" aria-label="Yangilash">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
            '<path d="M12 4a8 8 0 0 1 7.1 4.3l1.8-1.1v5.1h-5.1l1.8-1.1A6 6 0 1 0 18 16h2a8 8 0 0 1-8 8c-4.4 0-8-3.6-8-8h2a6 6 0 1 0 6-6z" />' +
          "</svg>" +
        "</button>"
      );
    }

    if (r.page === "admin") {
      if (hasSession) {
        items.push('<button class="btn btn-outline" id="logoutUser">Chiqish</button>');
      }
      $actions.innerHTML = items.join("");
      document.getElementById("manualRefresh")?.addEventListener("click", manualRefresh);
      document.getElementById("logoutUser")?.addEventListener("click", () => {
        clearUserSession();
        clearAdminToken();
        location.hash = "#register";
        toast("success", "Chiqildi");
      });
      return;
    }

    if (r.page === "register") {
      items.push('<button class="btn btn-main topbar-attract" id="openOldAccounts">Eski akkauntlar</button>');
    }
    if (!hasAdmin) {
      items.push('<button class="btn btn-outline" id="goAdminLogin">Admin panelga kirish</button>');
    }
    if (hasAdmin && r.page !== "admin") {
      items.push('<button class="btn btn-outline" id="goAdmin">Admin panel</button>');
    }
    if (hasSession) items.push('<button class="btn btn-outline" id="logoutUser">Chiqish</button>');

    $actions.innerHTML = items.join("");
    document.getElementById("manualRefresh")?.addEventListener("click", manualRefresh);
    document.getElementById("goAdminLogin")?.addEventListener("click", () => {
      location.hash = "#admin-login";
    });
    document.getElementById("openOldAccounts")?.addEventListener("click", () => {
      openOldAccountsModal();
    });
    document.getElementById("goAdmin")?.addEventListener("click", () => {
      location.hash = "#admin";
    });
    document.getElementById("logoutUser")?.addEventListener("click", () => {
      clearUserSession();
      clearAdminToken();
      location.hash = "#register";
      toast("success", "Chiqildi");
    });
  }

  async function manualRefresh() {
    const r = route();
    if (r.page === "register") {
      setLoading(true);
      try {
        await loadLocalDbFromCloud({ force: true });
        if (typeof oldAccountsRender === "function") {
          state.oldAccounts = loadOwnedAccounts();
          oldAccountsRender(state.oldAccounts);
        }
        toast("success", "Yangilandi");
      } catch (err) {
        toast("error", err.message || "Yangilashda xatolik");
      } finally {
        setLoading(false);
      }
      return;
    }
    if (r.page === "profile") {
      await renderProfile();
      return;
    }
    if (r.page === "admin") {
      await renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
    }
  }

  async function openOldAccountsModal() {
    if (document.getElementById("oldAccountsModal")) return;
    const modal = document.createElement("div");
    modal.className = "review-modal-backdrop";
    modal.id = "oldAccountsModal";
    modal.innerHTML = `
      <article class="review-modal-card old-accounts-modal">
        <div class="row">
          <h3 class="title" style="font-size:1.4rem;">Eski akkauntlar</h3>
          <button class="btn btn-outline" id="closeOldAccounts">Yopish</button>
        </div>
        <p class="muted">Oldin ochilgan akkauntlardan birini tanlab darhol kirishingiz mumkin.</p>
        <input class="field" id="oldAccountSearch" placeholder="Ism, familiya yoki telefon bo'yicha qidiring" />
        <div class="stack old-accounts-list" id="oldAccountsList">
          <p class="muted">Yuklanmoqda...</p>
        </div>
      </article>
    `;
    document.body.appendChild(modal);

    const close = () => {
      if (oldAccountsRender) {
        oldAccountsRender = null;
      }
      modal.remove();
    };
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        close();
      }
    });
    document.getElementById("closeOldAccounts")?.addEventListener("click", close);

    const listEl = document.getElementById("oldAccountsList");
    const searchEl = document.getElementById("oldAccountSearch");
    const renderAccounts = (accounts) => {
      const currentUserId = cleanText(state.user?.id || loadJson(K_USER)?.id);
      const search = cleanText(searchEl?.value).toLowerCase();
      const items = (Array.isArray(accounts) ? accounts : [])
        .filter((account) => cleanText(account.id) && cleanText(account.id) !== currentUserId)
        .filter((account) => {
          if (!search) return true;
          return (
            `${cleanText(account.firstName)} ${cleanText(account.lastName)}`.toLowerCase().includes(search) ||
            cleanText(account.phone).toLowerCase().includes(search) ||
            cleanText(account.className).toLowerCase().includes(search)
          );
        });
      if (!items.length) {
        listEl.innerHTML = '<p class="muted">Mos akkaunt topilmadi.</p>';
        return;
      }
      listEl.innerHTML = items
        .map((account) => `
          <article class="test-card old-account-card">
            <div class="row">
              <div>
                <h4 style="margin:0;">${h(account.firstName)} ${h(account.lastName)}</h4>
                <p class="muted" style="margin:4px 0 0;">${h(account.className)} | ${h(account.phone)}</p>
              </div>
              <button class="btn btn-main loginOldAccount" data-id="${h(account.id)}">Kirish</button>
            </div>
          </article>
        `)
        .join("");
      listEl.querySelectorAll(".loginOldAccount").forEach((btn) => {
        btn.addEventListener("click", async () => {
          setLoading(true);
          try {
            const result = await api("/auth/login-existing", {
              method: "POST",
              body: { userId: btn.dataset.id }
            });
            setUserSession(result.token, result.user);
            close();
            toast("success", "Akkauntga kirildi");
            location.hash = "#profile";
          } catch (error) {
            if (error?.status === 404) {
              removeOwnedAccount(btn.dataset.id);
              state.oldAccounts = loadOwnedAccounts();
              renderAccounts(state.oldAccounts);
            }
            toast("error", error.message);
          } finally {
            setLoading(false);
          }
        });
      });
    };

    state.oldAccounts = loadOwnedAccounts();
    renderAccounts(state.oldAccounts);
    oldAccountsRender = renderAccounts;

    searchEl?.addEventListener("input", () => renderAccounts(state.oldAccounts));
  }

  function renderRegister() {
    $app.innerHTML = `
      <section class="hero-grid register-hero">
        <article class="register-copy stack">
          <h1 class="title title-lg">27-maktab hakaton uchun royhatdan oting</h1>
        </article>

        <article class="card card-pad register-panel" id="regSection">
          <div class="row">
            <h2 class="title register-form-title">Ro'yxatdan o'tish</h2>
          </div>
          <form id="regForm" class="stack">
            <input class="field" name="firstName" placeholder="Ism" required />
            <input class="field" name="lastName" placeholder="Familiya" required />
            <input class="field" name="className" placeholder="Nechanchi sinf (masalan 9-A)" required />
            <input class="field" name="phone" placeholder="Telefon (+998901234567)" required />
            <button class="btn btn-main btn-block">Ro'yxatdan o'tish</button>
          </form>
        </article>
      </section>
    `;

    const regForm = document.getElementById("regForm");
    regForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fd = new FormData(form);
      const body = {
        firstName: String(fd.get("firstName") || "").trim(),
        lastName: String(fd.get("lastName") || "").trim(),
        className: String(fd.get("className") || "").trim(),
        phone: String(fd.get("phone") || "").trim()
      };
      setLoading(true);
      try {
        const r = await api("/auth/direct-register", { method: "POST", body });
        setUserSession(r.token, r.user);
        rememberOwnedAccount(r.user);
        toast("success", r.message || "Ro'yxatdan o'tdingiz");
        location.hash = "#profile";
      } catch (err) {
        toast("error", err.message);
      } finally {
        setLoading(false);
      }
    });

  }

  async function renderProfile(options = {}) {
    const silent = Boolean(options?.silent);
    const token = getUserToken();
    if (!token) return (location.hash = "#register");
    if (!silent) {
      $app.innerHTML = '<article class="card card-pad"><span class="loader"><span></span><span></span><span></span></span></article>';
      setLoading(true);
    }
    try {
      const [me, tests, teamsRes] = await Promise.all([
        api("/users/me", { token }),
        api("/tests", { token }),
        api("/users/teams", { token })
      ]);
      state.user = me.user;
      lastUserReviewVersion = getReviewNoticeVersion(state.user);
      state.userTeams = Array.isArray(teamsRes.teams) ? teamsRes.teams : [];
      if (Array.isArray(tests.sections)) {
        state.testSections = tests.sections;
        state.tests = tests.sections.flatMap((section) => section.tests || []);
      } else {
        state.tests = tests.tests || [];
        state.testSections = state.tests.length
          ? [
            {
              id: "all",
              name: "Barcha testlar",
              tests: state.tests
            }
          ]
          : [];
      }
      localStorage.setItem(K_USER, JSON.stringify(state.user));

      if (me.notice?.type === "team-removed" && !state.forcedLogoutActive) {
        state.forcedLogoutActive = true;
        const message = cleanText(me.notice.message) || "Jamoangiz chetlashtirildi";
        const teamName = cleanText(me.notice.teamName);
        const overlay = document.createElement("div");
        overlay.className = "review-modal-backdrop";
        overlay.id = "forcedLogoutModal";
        overlay.innerHTML = `
          <article class="review-modal-card review-modal-fail">
            <p class="review-modal-kicker">Muhim xabar</p>
            <h3 class="review-modal-title">${h(message)}</h3>
            <p class="review-modal-text">${teamName ? `Jamoa: ${h(teamName)}` : "Akkauntdan chiqish amalga oshiriladi."}</p>
            <p class="muted">3 soniyadan keyin avtomatik chiqasiz.</p>
          </article>
        `;
        document.body.appendChild(overlay);
        if (state.forcedLogoutTimer) {
          clearTimeout(state.forcedLogoutTimer);
        }
        state.forcedLogoutTimer = setTimeout(() => {
          document.getElementById("forcedLogoutModal")?.remove();
          clearUserSession();
          location.hash = "#register";
          toast("error", "Jamoa chetlashtirildi. Qayta kiring.");
        }, 3000);
      }
    } catch (err) {
      if (err.status === 401) {
        clearUserSession();
        location.hash = "#register";
      }
      toast("error", err.message);
      if (!silent) {
        setLoading(false);
      }
      return;
    }
    if (!silent) {
      setLoading(false);
    }

    const t = state.testSections
      .map((section) => {
        const sectionTests = Array.isArray(section.tests) ? section.tests : [];
        const items = sectionTests
          .map((x) => `
            <article class="test-card">
              <h4 style="margin:0 0 6px;">${h(x.title)}</h4>
              <p class="muted" style="margin:0 0 8px;">${h(x.description || "Ta'rif yo'q")}</p>
              <p class="muted" style="margin:0 0 8px;">Savollar: <b>${x.questionCount}</b></p>
              <button class="btn btn-main btn-block startTest" data-id="${x.id}">Testni boshlash</button>
            </article>
          `)
          .join("");
        return `
          <article class="test-card stack">
            <div class="row">
              <h3 style="margin:0;">${h(section.name || "Bo'lim")}</h3>
              <span class="badge">${sectionTests.length} ta test</span>
            </div>
            ${items || '<p class="muted">Bu bo\'limda test yo\'q.</p>'}
          </article>
        `;
      })
      .join("");

    const fullName = `${h(state.user.firstName)} ${h(state.user.lastName)}`.trim();
    const initial = h(String(state.user.firstName || "F").trim().slice(0, 1).toUpperCase());
    const phoneText = h(state.user.phone || "Telefon kiritilmagan");
    const reviewNote = cleanText(state.user.statusNote);
    const isFailed = state.user.status === "failed";
    const isPassed = state.user.status === "passed";
    const reviewNoticeText =
      isFailed
        ? reviewNote || "Admin qaroriga ko'ra siz testdan o'tmadingiz."
        : isPassed
          ? reviewNote || "Tabriklaymiz, admin sizni testdan o'tdi deb belgiladi."
          : "";
    const shouldShowReviewNotice = Boolean(reviewNoticeText) && !hasSeenReviewNotice(state.user);
    const statusInfo =
      state.user.status === "passed"
        ? "Admin holati: O'tdingiz"
        : state.user.status === "failed"
          ? "Admin holati: O'tmadingiz"
          : "Admin holati: Tekshiruvda";
    const teamsHtml = state.userTeams
      .map((team) => {
        const teammates = (Array.isArray(team.members) ? team.members : []).filter(
          (member) => cleanText(member.id) !== cleanText(state.user.id)
        );
        const mateRows = teammates.length
          ? teammates
            .map(
              (mate) => `
                <li class="team-member-item">
                  <b>${h(mate.firstName)} ${h(mate.lastName)}</b>
                  <span class="muted">${h(mate.className)} | ${h(mate.phone)}</span>
                </li>
              `
            )
            .join("")
          : '<li class="muted">Hozircha jamoadosh yo\'q.</li>';
        return `
          <article class="test-card stack">
            <div class="row">
              <h3 style="margin:0;">${h(team.name)}</h3>
              <span class="badge">${Array.isArray(team.members) ? team.members.length : 0} a'zo</span>
            </div>
            ${team.description ? `<p class="muted">${h(team.description)}</p>` : ""}
            <ul class="team-member-list">${mateRows}</ul>
          </article>
        `;
      })
      .join("");

    $app.innerHTML = `
      <section class="stack profile-page">
        <h1 class="title title-lg">Foydalanuvchi profili</h1>
        <article class="card card-pad profile-hero-card">
          <div class="profile-hero-header">
            <div class="profile-avatar">${initial}</div>
            <div class="profile-hero-headtext">
              <h2 class="title profile-fullname">${fullName}</h2>
              <p class="muted profile-headline">Xush kelibsiz</p>
              <p class="muted profile-headline">${phoneText}</p>
              <p class="muted profile-headline">${h(statusInfo)}</p>
            </div>
          </div>
          <div class="profile-hero-divider"></div>
          <div class="profile-hero-grid">
            <article class="profile-info-tile">
              <p class="profile-label">Sinf</p>
              <p class="profile-value">${h(state.user.className)}</p>
            </article>
            <article class="profile-info-tile">
              <p class="profile-label">Telefon</p>
              <p class="profile-value profile-phone-value">${phoneText}</p>
            </article>
          </div>
        </article>
        ${reviewNote
        ? `
              <article class="card card-pad ${isFailed ? "review-note-fail" : "review-note-pass"}">
                <p class="profile-label">Admin izohi</p>
                <p class="review-note-text">${h(reviewNote)}</p>
              </article>
            `
        : ""
      }
        <article class="card card-pad stack profile-tests-card">
          <div class="row"><h2 class="title" style="font-size:1.2rem;margin:0;">Mavjud testlar</h2><span class="badge">${state.tests.length} ta</span></div>
          <div class="test-grid">${t || '<p class="muted">Hozircha testlar yo\'q.</p>'}</div>
        </article>
        <article class="card card-pad stack">
          <div class="row"><h2 class="title" style="font-size:1.2rem;margin:0;">Jamoadoshlar</h2><span class="badge">${state.userTeams.length} ta jamoa</span></div>
          <div class="test-grid">${teamsHtml || '<p class="muted">Siz hali biror jamoaga qo\'shilmagansiz.</p>'}</div>
        </article>
        ${shouldShowReviewNotice
        ? `
              <div class="review-modal-backdrop" id="reviewNoticeModal">
                <article class="review-modal-card ${isFailed ? "review-modal-fail" : "review-modal-pass"}">
                  <p class="review-modal-kicker">Admin qarori</p>
                  <h3 class="review-modal-title">${isFailed ? "Siz testdan o'tmadingiz" : "Siz testdan o'tdingiz"}</h3>
                  <p class="review-modal-text">${h(reviewNoticeText)}</p>
                  <button class="btn btn-main btn-block" id="closeReviewNotice">Yopish</button>
                </article>
              </div>
            `
        : ""
      }
      </section>
    `;

    document.querySelectorAll(".startTest").forEach((btn) => {
      btn.addEventListener("click", () => (location.hash = `#test/${btn.dataset.id}`));
    });
    document.getElementById("closeReviewNotice")?.addEventListener("click", () => {
      markReviewNoticeSeen(state.user);
      document.getElementById("reviewNoticeModal")?.remove();
    });
  }

  async function renderTest(id) {
    const token = getUserToken();
    if (!token) return (location.hash = "#register");
    $app.innerHTML = '<article class="card card-pad"><span class="loader"><span></span><span></span><span></span></span></article>';
    setLoading(true);
    try {
      const r = await api(`/tests/${id}`, { token });
      state.currentTest = r.test;
    } catch (err) {
      toast("error", err.message);
      location.hash = "#profile";
      setLoading(false);
      return;
    }
    setLoading(false);

    const qs = state.currentTest.questions
      .map((q, i) => `
        <article class="test-card stack">
          <p style="margin:0;font-weight:700;">${i + 1}. ${h(q.text)}</p>
          <div class="option-grid">
            ${["A", "B", "C", "D"]
          .map((k) => `<label class="option"><input style="display:none;" type="radio" name="q_${q.id}" value="${k}" /> <b>${k})</b> ${h(q.options[k])}</label>`)
          .join("")}
          </div>
        </article>
      `)
      .join("");

    $app.innerHTML = `
      <section class="stack">
        <div class="row"><h1 class="title title-lg">Test topshirish</h1><button class="btn btn-outline" id="backProfile">Profilga qaytish</button></div>
        <article class="card card-pad stack">
          <h2 class="title" style="font-size:1.2rem;margin:0;">${h(state.currentTest.title)}</h2>
          <p class="muted" style="margin:0;">${h(state.currentTest.description || "Ta'rif yo'q")}</p>
          <form id="submitTest" class="stack">${qs}<button class="btn btn-main btn-block">Testni yakunlash</button></form>
        </article>
      </section>
    `;

    document.getElementById("backProfile").addEventListener("click", () => (location.hash = "#profile"));
    document.querySelectorAll(".option input").forEach((i) => {
      i.addEventListener("change", () => {
        document.querySelectorAll(`input[name="${i.name}"]`).forEach((x) => x.closest(".option").classList.toggle("active", x.checked));
      });
    });
    document.getElementById("submitTest").addEventListener("submit", async (e) => {
      e.preventDefault();
      const answers = {};
      state.currentTest.questions.forEach((q) => {
        const c = document.querySelector(`input[name="q_${q.id}"]:checked`);
        if (c) answers[q.id] = c.value;
      });
      setLoading(true);
      try {
        const r = await api(`/tests/${state.currentTest.id}/submit`, { method: "POST", token, body: { answers } });
        toast("success", r.message || "Javoblar yuborildi", 6200);
        location.hash = "#profile";
      } catch (err) {
        toast("error", err.message);
      } finally {
        setLoading(false);
      }
    });
  }

  function renderAdminLogin() {
    $app.innerHTML = `
      <section style="min-height:calc(100vh - 130px);display:grid;place-items:center;">
        <article class="card card-pad" style="width:min(460px,100%);">
          <h1 class="title title-lg" style="font-size:1.9rem;">Boshqaruv paneliga kirish</h1>
          <form id="adminLogin" class="stack">
            <input class="field" name="password" type="password" placeholder="Parol" required />
            <button class="btn btn-main btn-block">Kirish</button>
          </form>
        </article>
      </section>
    `;

    document.getElementById("adminLogin").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      setLoading(true);
      try {
        const r = await api("/admin/login", {
          method: "POST",
          body: { password: String(fd.get("password") || "") }
        });
        clearUserSession();
        setAdminToken(r.token);
        toast("success", "Boshqaruv paneliga kirildi");
        location.hash = "#admin";
      } catch (err) {
        toast("error", err.message);
      } finally {
        setLoading(false);
      }
    });
  }

  async function openAttemptDetailModal(attemptId, token) {
    const existing = document.getElementById("attemptDetailModal");
    if (existing) existing.remove();
    const overlay = document.createElement("div");
    overlay.className = "review-modal-backdrop";
    overlay.id = "attemptDetailModal";
    overlay.innerHTML = `
      <article class="review-modal-card attempt-detail-modal">
        <div class="row">
          <h3 class="title" style="font-size:1.4rem;">Natija batafsil</h3>
          <button class="btn btn-outline" id="closeAttemptDetail">Yopish</button>
        </div>
        <div class="stack" id="attemptDetailContent">
          <p class="muted">Yuklanmoqda...</p>
        </div>
      </article>
    `;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    document.getElementById("closeAttemptDetail")?.addEventListener("click", close);

    const content = document.getElementById("attemptDetailContent");
    try {
      const response = await api(`/admin/attempts/${attemptId}/detail`, { token });
      const detail = response.detail || {};
      const rows = Array.isArray(detail.rows) ? detail.rows : [];
      content.innerHTML = `
        <p class="muted" style="margin:0;">
          ${h(detail.user ? `${detail.user.firstName} ${detail.user.lastName}` : "Noma'lum foydalanuvchi")}
          | ${h(detail.test?.title || "Test")}
          | ${h(formatDateTime(detail.submittedAt))}
        </p>
        <div class="stack">
          ${rows.map((row, index) => `
            <article class="test-card stack">
              <h4 style="margin:0;">${index + 1}. ${h(row.text)}</h4>
              <p class="muted" style="margin:0;">Belgilagan javob: <b>${h(row.userAnswer || "-")}</b></p>
              <p class="muted" style="margin:0;">To'g'ri javob: <b>${h(row.correctAnswer || "-")}</b></p>
              <div class="option-grid">
                ${["A", "B", "C", "D"].map((optionKey) => `
                  <div class="option ${cleanText(row.userAnswer) === optionKey ? "active" : ""}">
                    <b>${optionKey})</b> ${h(row.options?.[optionKey] || "-")}
                  </div>
                `).join("")}
              </div>
              ${row.isCorrect ? '<span class="status status-pass">To\'g\'ri</span>' : '<span class="status status-fail">Noto\'g\'ri</span>'}
            </article>
          `).join("") || '<p class="muted">Batafsil ma\'lumot topilmadi.</p>'}
        </div>
      `;
    } catch (error) {
      content.innerHTML = `<p class="muted">${h(error.message || "Batafsil ma'lumot yuklanmadi.")}</p>`;
    }
  }

  async function renderAdmin(
    userSearch = state.adminUserSearch || "",
    attemptSearch = state.adminAttemptSearch || "",
    options = {}
  ) {
    const silent = Boolean(options?.silent);
    const token = getAdminToken();
    if (!token) return (location.hash = "#admin-login");
    state.adminUserSearch = cleanText(userSearch);
    state.adminAttemptSearch = cleanText(attemptSearch);
    if (!silent) {
      $app.innerHTML = '<article class="card card-pad"><span class="loader"><span></span><span></span><span></span></span></article>';
      setLoading(true);
    }
    try {
      const [u, s, a, teamsRes] = await Promise.all([
        api(
          state.adminUserSearch
            ? `/admin/users?search=${encodeURIComponent(state.adminUserSearch)}`
            : "/admin/users",
          { token }
        ),
        api("/admin/sections", { token }),
        api(
          state.adminAttemptSearch
            ? `/admin/attempts?search=${encodeURIComponent(state.adminAttemptSearch)}`
            : "/admin/attempts",
          { token }
        ),
        api("/admin/teams", { token })
      ]);
      state.adminUsers = u.users || [];
      state.adminSections = s.sections || [];
      state.adminAttempts = a.attempts || [];
      state.adminTeams = teamsRes.teams || [];

      if (!state.adminSections.some((section) => section.id === state.adminActiveSectionId)) {
        state.adminActiveSectionId = state.adminSections[0]?.id || "";
        state.editingTestId = "";
      }
      if (!state.adminTeams.some((team) => team.id === state.adminActiveTeamId)) {
        state.adminActiveTeamId = state.adminTeams[0]?.id || "";
        state.editingTeamId = "";
      }

      if (state.adminActiveSectionId) {
        const sectionTests = await api(`/admin/sections/${state.adminActiveSectionId}/tests`, { token });
        state.adminSectionTests = sectionTests.tests || [];
      } else {
        state.adminSectionTests = [];
      }
    } catch (err) {
      if (err.status === 401) {
        clearAdminToken();
        location.hash = "#admin-login";
      }
      toast("error", err.message);
      if (!silent) {
        setLoading(false);
      }
      return;
    }
    if (!silent) {
      setLoading(false);
    }
    const autoFocusUserId = state.adminUserSearch && state.adminUsers.length ? state.adminUsers[0]._id : "";

    const users = state.adminUsers
      .map((u) => `
        <article class="test-card stack" data-user-card="${u._id}">
          <div class="row"><h3 style="margin:0;">${h(u.firstName)} ${h(u.lastName)}</h3>${statusHtml(u.status, true)}</div>
          <p class="muted" style="margin:0;">Sinf: ${h(u.className)}</p>
          <p class="muted" style="margin:0;">Telefon: ${h(u.phone)}</p>
          ${u.statusNote ? `<p class="admin-note-text" style="margin:0;">Izoh: ${h(u.statusNote)}</p>` : ""}
          <div class="row">
            <button class="btn btn-outline editUser" data-id="${u._id}">Tahrirlash</button>
            <button class="btn btn-danger delUser" data-id="${u._id}">O'chirish</button>
          </div>
        </article>
      `)
      .join("");

    const sections = state.adminSections
      .map((section) => `
        <article class="test-card stack">
          <div class="row">
            <h3 style="margin:0;">${h(section.name)}</h3>
            <span class="badge">${section.testCount}/7</span>
          </div>
          <p class="muted" style="margin:0;">${h(section.description || "Tavsif yo'q")}</p>
          <div class="row">
            <button class="btn btn-outline openSection" data-id="${section.id}">Ochish</button>
            <button class="btn btn-outline editSection" data-id="${section.id}">Tahrirlash</button>
            <button class="btn btn-danger delSection" data-id="${section.id}">O'chirish</button>
          </div>
        </article>
      `)
      .join("");

    const attempts = state.adminAttempts
      .map((attempt) => `
        <article class="test-card stack">
          <div class="row">
            <h3 style="margin:0;">${h(attempt.userName)}</h3>
            <span class="badge">${attempt.correctCount}/${attempt.totalQuestions}</span>
          </div>
          <p class="muted" style="margin:0;">Sinf: ${h(attempt.userClassName)} | Telefon: ${h(attempt.userPhone)}</p>
          <p class="muted" style="margin:0;">Bo'lim/Test: ${h(attempt.sectionName)} / ${h(attempt.testTitle)}</p>
          <p class="muted" style="margin:0;">Natija: ${attempt.correctCount} ta to'g'ri, ${attempt.totalQuestions} tadan (${attempt.scorePercent}%)</p>
          <p class="muted" style="margin:0;">Topshirilgan vaqt: ${h(formatDateTime(attempt.submittedAt))}</p>
          <div class="row">
            ${statusHtml(attempt.reviewStatus || "pending", true)}
            <span class="badge">${attempt.reviewedAt ? `Tekshirildi: ${h(formatDateTime(attempt.reviewedAt))}` : "Tekshiruv kutilmoqda"}</span>
          </div>
          ${attempt.reviewNote ? `<p class="admin-note-text" style="margin:0;">Admin izohi: ${h(attempt.reviewNote)}</p>` : ""}
          <div class="row">
            <button class="btn btn-outline reviewPassed" data-id="${attempt.id}">O'tdi</button>
            <button class="btn btn-danger reviewFailed" data-id="${attempt.id}">O'tmadi</button>
            <button class="btn btn-outline reviewPending" data-id="${attempt.id}">Kutilmoqda</button>
            <button class="btn btn-outline reviewDetail" data-id="${attempt.id}">Batafsil</button>
          </div>
        </article>
      `)
      .join("");

    const activeTeam = state.adminTeams.find((team) => team.id === state.adminActiveTeamId);
    const editingTeam = state.adminTeams.find((team) => team.id === state.editingTeamId);
    const teams = state.adminTeams
      .map((team) => `
        <article class="test-card stack ${team.id === state.adminActiveTeamId ? "focus-card" : ""}">
          <div class="row">
            <h3 style="margin:0;">${h(team.name)}</h3>
            <span class="badge">${Array.isArray(team.members) ? team.members.length : Number(team.memberCount || 0)} a'zo</span>
          </div>
          <p class="muted" style="margin:0;">${h(team.description || "Tavsif yo'q")}</p>
          <div class="row admin-action-wrap">
            <button class="btn btn-outline openTeam" data-id="${team.id}">Ochish</button>
            <button class="btn btn-outline editTeam" data-id="${team.id}">Tahrirlash</button>
            <button class="btn btn-danger delTeam" data-id="${team.id}">O'chirish</button>
          </div>
        </article>
      `)
      .join("");
    const memberIds = new Set((activeTeam?.members || []).map((member) => cleanText(member.id || member)));
    const selectableUsers = state.adminUsers.filter((user) => !memberIds.has(cleanText(user._id)));
    const memberOptions = selectableUsers
      .map((user) => `<option value="${user._id}">${h(user.firstName)} ${h(user.lastName)} | ${h(user.className)}</option>`)
      .join("");
    const activeTeamMembers = (activeTeam?.members || [])
      .map((member) => {
        const userId = cleanText(member.id || member.userId || member);
        const fallbackUser = state.adminUsers.find((user) => user._id === userId);
        const firstName = cleanText(member.firstName) || cleanText(fallbackUser?.firstName) || "Noma'lum";
        const lastName = cleanText(member.lastName) || cleanText(fallbackUser?.lastName);
        const className = cleanText(member.className) || cleanText(fallbackUser?.className);
        const phone = cleanText(member.phone) || cleanText(fallbackUser?.phone);
        return `
          <li class="team-member-item">
            <div class="team-member-main">
              <b>${h(`${firstName} ${lastName}`.trim())}</b>
              <span class="muted">${h(className)} | ${h(phone)}</span>
            </div>
            <button class="btn btn-danger removeTeamMember" data-team-id="${h(activeTeam?.id || "")}" data-user-id="${h(userId)}">Olib tashlash</button>
          </li>
        `;
      })
      .join("");

    const activeSection = state.adminSections.find(
      (section) => section.id === state.adminActiveSectionId
    );
    const sectionLimitReached =
      Boolean(activeSection) &&
      Number(activeSection?.testCount || 0) >= 7 &&
      !state.editingTestId;
    const editingTest = state.adminSectionTests.find(
      (test) => test.id === state.editingTestId
    );
    const editingQuestion = editingTest?.questions?.[0] || {};

    const sectionTests = state.adminSectionTests
      .map((test) => `
        <article class="test-card stack">
          <h3 style="margin:0;">${h(test.title)}</h3>
          <p class="muted" style="margin:0;">${h(test.description || "Tavsif yo'q")}</p>
          <p class="muted" style="margin:0;">Savollar: ${test.questionCount}</p>
          <div class="row">
            <button class="btn btn-outline editTest" data-id="${test.id}">Tahrirlash</button>
            <button class="btn btn-danger delTest" data-id="${test.id}">O'chirish</button>
          </div>
        </article>
      `)
      .join("");

    $app.innerHTML = `
      <section class="stack">
        <div class="row"><h1 class="title title-lg">Boshqaruv paneli</h1><div class="row"><button id="tabUsers" class="btn btn-outline">1. Foydalanuvchilar</button><button id="tabTests" class="btn btn-outline">2. Bo'lim va testlar</button><button id="tabAttempts" class="btn btn-outline">3. Test natijalari</button><button id="tabTeams" class="btn btn-outline">4. Jamoalar</button></div></div>
        <article class="card card-pad stack" id="usersPanel" style="${state.adminTab === "users" ? "display:grid;" : "display:none;"}">
          <form id="searchUsers" class="row"><input class="field" name="search" value="${h(state.adminUserSearch)}" placeholder="Ism yoki telefon bo'yicha qidiring" style="flex:1;min-width:220px;" /><button class="btn btn-main">Qidirish</button></form>
          <p class="muted" style="margin:0;">Qidirilganda mos foydalanuvchiga avtomatik olib boriladi.</p>
          ${users || '<p class="muted">Foydalanuvchi topilmadi.</p>'}
        </article>
        <section class="stack" id="testsPanel" style="${state.adminTab === "tests" ? "display:grid;" : "display:none;"}">
          <article class="card card-pad stack">
            <h2 class="title" style="font-size:1.2rem;margin:0;">1-qadam: Bo'lim yaratish</h2>
            <form id="createSection" class="stack">
              <input class="field" name="name" placeholder="Bo'lim nomi" required />
              <textarea class="field" name="description" rows="3" placeholder="Bo'lim tavsifi"></textarea>
              <button class="btn btn-main">Bo'limni saqlash</button>
            </form>
            <div class="stack">${sections || '<p class="muted">Hozircha bo\'limlar yo\'q.</p>'}</div>
          </article>
          <article class="card card-pad stack">
            <div class="row"><h2 class="title" style="font-size:1.2rem;margin:0;">2-qadam: Test qo'shish</h2><span class="badge">${activeSection ? h(activeSection.name) : "Bo'lim tanlanmagan"}</span></div>
            ${activeSection
        ? `
                  <p class="muted" style="margin:0;">Har bir bo'limga maksimal 7 ta test qo'shiladi.</p>
                  ${sectionLimitReached
          ? '<span class="status status-fail">Bu bo\'lim to\'lgan (7/7). Yangi test qo\'shish uchun avval bir testni o\'chiring.</span>'
          : ""
        }
                  <form id="upsertTest" class="stack">
                    <input class="field" name="title" placeholder="Test nomi" value="${h(editingTest?.title || "")}" required />
                    <textarea class="field" name="description" rows="2" placeholder="Test tavsifi">${h(editingTest?.description || "")}</textarea>
                    <p class="form-label">1. Savol matni</p>
                    <input class="field" name="questionText" placeholder="1-savol matni" value="${h(editingQuestion?.text || "")}" required />
                    <p class="form-label">2. Javob variantlari</p>
                    <input class="field" name="optionA" placeholder="A varianti" value="${h(editingQuestion?.optionA || "")}" required />
                    <input class="field" name="optionB" placeholder="B varianti" value="${h(editingQuestion?.optionB || "")}" required />
                    <input class="field" name="optionC" placeholder="C varianti" value="${h(editingQuestion?.optionC || "")}" required />
                    <input class="field" name="optionD" placeholder="D varianti" value="${h(editingQuestion?.optionD || "")}" required />
                    <p class="form-label">3. To'g'ri javobni belgilang</p>
                    <select class="field" name="correctAnswer" required>
                      <option value="">To'g'ri javobni tanlang</option>
                      <option value="A" ${editingQuestion?.correctAnswer === "A" ? "selected" : ""}>A</option>
                      <option value="B" ${editingQuestion?.correctAnswer === "B" ? "selected" : ""}>B</option>
                      <option value="C" ${editingQuestion?.correctAnswer === "C" ? "selected" : ""}>C</option>
                      <option value="D" ${editingQuestion?.correctAnswer === "D" ? "selected" : ""}>D</option>
                    </select>
                    <button class="btn btn-main" ${sectionLimitReached ? "disabled" : ""}>${state.editingTestId ? "Testni yangilash" : "Testni saqlash"}</button>
                    ${state.editingTestId
          ? '<button class="btn btn-outline" type="button" id="cancelTestEdit">Bekor qilish</button>'
          : ""
        }
                  </form>
                `
        : '<p class="muted">Avval bo\'lim yarating yoki bo\'limni tanlang.</p>'
      }
            <div class="stack">${sectionTests || '<p class="muted">Bu bo\'limda test yo\'q.</p>'}</div>
          </article>
        </section>
        <article class="card card-pad stack" id="attemptsPanel" style="${state.adminTab === "attempts" ? "display:grid;" : "display:none;"}">
          <form id="searchAttempts" class="row">
            <input class="field" name="search" value="${h(state.adminAttemptSearch)}" placeholder="Ism, telefon, test yoki bo'lim bo'yicha qidiring" style="flex:1;min-width:220px;" />
            <button class="btn btn-main">Qidirish</button>
          </form>
          <p class="muted" style="margin:0;">Bu bo'limda test ishlaganlar chiqadi. Natijaga qarab holatni belgilang.</p>
          ${attempts || '<p class="muted">Hozircha test ishlaganlar yo\'q.</p>'}
        </article>
        <section class="stack" id="teamsPanel" style="${state.adminTab === "teams" ? "display:grid;" : "display:none;"}">
          <article class="card card-pad stack">
            <div class="row">
              <h2 class="title" style="font-size:1.2rem;margin:0;">Jamoa yaratish</h2>
              <span class="badge">${state.editingTeamId ? "Tahrirlash" : "Yangi jamoa"}</span>
            </div>
            <form id="upsertTeam" class="stack">
              <input class="field" name="name" placeholder="Jamoa nomi" value="${h(editingTeam?.name || "")}" required />
              <textarea class="field" name="description" rows="3" placeholder="Jamoa tavsifi">${h(editingTeam?.description || "")}</textarea>
              <button class="btn btn-main">${state.editingTeamId ? "Jamoani yangilash" : "Jamoani saqlash"}</button>
              ${state.editingTeamId ? '<button class="btn btn-outline" type="button" id="cancelTeamEdit">Bekor qilish</button>' : ""}
            </form>
            <div class="stack">${teams || '<p class="muted">Hozircha jamoalar yo\'q.</p>'}</div>
          </article>
          <article class="card card-pad stack">
            <div class="row">
              <h2 class="title" style="font-size:1.2rem;margin:0;">Jamoa a\'zolari</h2>
              <span class="badge">${activeTeam ? h(activeTeam.name) : "Jamoa tanlanmagan"}</span>
            </div>
            ${activeTeam
              ? `
                <p class="muted" style="margin:0;">Bir foydalanuvchi bir nechta jamoada bo\'lishi mumkin.</p>
                <form id="addTeamMember" class="stack">
                  <select class="field" name="userId" ${memberOptions ? "" : "disabled"} required>
                    <option value="">Foydalanuvchini tanlang</option>
                    ${memberOptions}
                  </select>
                  <button class="btn btn-main" ${memberOptions ? "" : "disabled"}>A'zo qo\'shish</button>
                </form>
                <ul class="team-member-list admin-team-member-list">
                  ${activeTeamMembers || '<li class="muted">Bu jamoada hozircha a\'zolar yo\'q.</li>'}
                </ul>
              `
              : '<p class="muted">Avval jamoani tanlang.</p>'
            }
          </article>
        </section>
      </section>
    `;

    const switchTab = (tab) => {
      state.adminTab = tab;
      document.getElementById("usersPanel").style.display = tab === "users" ? "grid" : "none";
      document.getElementById("testsPanel").style.display = tab === "tests" ? "grid" : "none";
      document.getElementById("attemptsPanel").style.display = tab === "attempts" ? "grid" : "none";
      document.getElementById("teamsPanel").style.display = tab === "teams" ? "grid" : "none";
    };
    document.getElementById("tabUsers").addEventListener("click", () => switchTab("users"));
    document.getElementById("tabTests").addEventListener("click", () => switchTab("tests"));
    document.getElementById("tabAttempts").addEventListener("click", () => switchTab("attempts"));
    document.getElementById("tabTeams").addEventListener("click", () => switchTab("teams"));
    document.getElementById("searchUsers").addEventListener("submit", (e) => {
      e.preventDefault();
      const v = String(new FormData(e.currentTarget).get("search") || "").trim();
      state.adminTab = "users";
      renderAdmin(v, state.adminAttemptSearch);
    });
    document.getElementById("searchAttempts")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = String(new FormData(e.currentTarget).get("search") || "").trim();
      state.adminTab = "attempts";
      renderAdmin(state.adminUserSearch, v);
    });

    document.querySelectorAll(".delUser").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Foydalanuvchini o'chirasizmi?")) return;
        setLoading(true);
        try {
          await api(`/admin/users/${btn.dataset.id}`, { method: "DELETE", token });
          toast("success", "Foydalanuvchi o'chirildi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".editUser").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const u = state.adminUsers.find((x) => x._id === btn.dataset.id);
        if (!u) return;
        const firstName = prompt("Ism", u.firstName); if (firstName === null) return;
        const lastName = prompt("Familiya", u.lastName); if (lastName === null) return;
        const className = prompt("Sinf", u.className); if (className === null) return;
        const statusInput = prompt("Holat (kutilmoqda/o'tdi/o'tmadi)", statusToUzbek(u.status));
        if (statusInput === null) return;
        const status = statusFromUzbekInput(statusInput);
        if (!["pending", "passed", "failed"].includes(status)) {
          return toast("error", "Holat noto'g'ri kiritildi");
        }
        let statusNote = "";
        if (status === "failed") {
          const noteInput = prompt("O'tmadi sababi (izoh)", u.statusNote || "");
          if (noteInput === null) return;
          statusNote = String(noteInput || "").trim();
          if (!statusNote) {
            return toast("error", "O'tmadi uchun izoh majburiy");
          }
        }
        setLoading(true);
        try {
          await api(`/admin/users/${u._id}`, {
            method: "PUT",
            token,
            body: { firstName, lastName, className, status, statusNote }
          });
          toast("success", "Foydalanuvchi yangilandi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.getElementById("createSection")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      setLoading(true);
      try {
        await api("/admin/sections", {
          method: "POST",
          token,
          body: {
            name: String(fd.get("name") || "").trim(),
            description: String(fd.get("description") || "").trim()
          }
        });
        state.adminTab = "tests";
        toast("success", "Bo'lim yaratildi");
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      } catch (err) {
        toast("error", err.message);
        setLoading(false);
      }
    });

    document.querySelectorAll(".openSection").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.adminActiveSectionId = btn.dataset.id;
        state.adminTab = "tests";
        state.editingTestId = "";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      });
    });

    document.querySelectorAll(".editSection").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const section = state.adminSections.find((item) => item.id === btn.dataset.id);
        if (!section) return;
        const name = prompt("Bo'lim nomi", section.name);
        if (name === null) return;
        const description = prompt("Bo'lim tavsifi", section.description || "");
        if (description === null) return;
        setLoading(true);
        try {
          await api(`/admin/sections/${section.id}`, {
            method: "PUT",
            token,
            body: { name, description }
          });
          state.adminTab = "tests";
          toast("success", "Bo'lim yangilandi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".delSection").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Bo'lim va ichidagi testlarni o'chirasizmi?")) return;
        setLoading(true);
        try {
          await api(`/admin/sections/${btn.dataset.id}`, {
            method: "DELETE",
            token
          });
          if (state.adminActiveSectionId === btn.dataset.id) {
            state.adminActiveSectionId = "";
            state.editingTestId = "";
          }
          state.adminTab = "tests";
          toast("success", "Bo'lim o'chirildi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.getElementById("upsertTest")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.adminActiveSectionId) {
        return toast("error", "Avval bo'lim tanlang");
      }
      const fd = new FormData(e.currentTarget);
      const body = {
        sectionId: state.adminActiveSectionId,
        title: String(fd.get("title") || "").trim(),
        description: String(fd.get("description") || "").trim(),
        questionText: String(fd.get("questionText") || "").trim(),
        optionA: String(fd.get("optionA") || "").trim(),
        optionB: String(fd.get("optionB") || "").trim(),
        optionC: String(fd.get("optionC") || "").trim(),
        optionD: String(fd.get("optionD") || "").trim(),
        correctAnswer: String(fd.get("correctAnswer") || "").trim().toUpperCase()
      };

      setLoading(true);
      try {
        if (state.editingTestId) {
          await api(`/admin/tests/${state.editingTestId}`, {
            method: "PUT",
            token,
            body
          });
          toast("success", "Test yangilandi");
        } else {
          await api(`/admin/sections/${state.adminActiveSectionId}/tests`, {
            method: "POST",
            token,
            body
          });
          toast("success", "Test saqlandi");
        }
        state.editingTestId = "";
        state.adminTab = "tests";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      } catch (err) {
        toast("error", err.message);
        setLoading(false);
      }
    });

    document.getElementById("cancelTestEdit")?.addEventListener("click", () => {
      state.editingTestId = "";
      state.adminTab = "tests";
      renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
    });

    document.querySelectorAll(".editTest").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.editingTestId = btn.dataset.id;
        state.adminTab = "tests";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      });
    });

    document.querySelectorAll(".delTest").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Testni o'chirasizmi?")) return;
        setLoading(true);
        try {
          await api(`/admin/tests/${btn.dataset.id}`, {
            method: "DELETE",
            token
          });
          if (state.editingTestId === btn.dataset.id) {
            state.editingTestId = "";
          }
          state.adminTab = "tests";
          toast("success", "Test o'chirildi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".reviewPassed").forEach((btn) => {
      btn.addEventListener("click", async () => {
        setLoading(true);
        try {
          await api(`/admin/attempts/${btn.dataset.id}/review`, {
            method: "POST",
            token,
            body: { status: "passed", note: "" }
          });
          state.adminTab = "attempts";
          toast("success", "Natija 'o'tdi' deb belgilandi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".reviewFailed").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const note = prompt("O'tmadi sababi (izoh) ni yozing:", "");
        if (note === null) return;
        const reason = String(note || "").trim();
        if (!reason) {
          return toast("error", "Izoh kiritish majburiy");
        }
        setLoading(true);
        try {
          await api(`/admin/attempts/${btn.dataset.id}/review`, {
            method: "POST",
            token,
            body: { status: "failed", note: reason }
          });
          state.adminTab = "attempts";
          toast("success", "Natija 'o'tmadi' deb belgilandi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".reviewPending").forEach((btn) => {
      btn.addEventListener("click", async () => {
        setLoading(true);
        try {
          await api(`/admin/attempts/${btn.dataset.id}/review`, {
            method: "POST",
            token,
            body: { status: "pending", note: "" }
          });
          state.adminTab = "attempts";
          toast("success", "Natija tekshiruvga qaytarildi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.querySelectorAll(".reviewDetail").forEach((btn) => {
      btn.addEventListener("click", () => {
        openAttemptDetailModal(btn.dataset.id, token);
      });
    });

    document.getElementById("upsertTeam")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const body = {
        name: String(fd.get("name") || "").trim(),
        description: String(fd.get("description") || "").trim()
      };
      setLoading(true);
      try {
        if (state.editingTeamId) {
          await api(`/admin/teams/${state.editingTeamId}`, { method: "PUT", token, body });
          toast("success", "Jamoa yangilandi");
        } else {
          const created = await api("/admin/teams", { method: "POST", token, body });
          const createdId = cleanText(created?.team?.id);
          if (createdId) {
            state.adminActiveTeamId = createdId;
          }
          toast("success", "Jamoa yaratildi");
        }
        state.editingTeamId = "";
        state.adminTab = "teams";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      } catch (err) {
        toast("error", err.message);
        setLoading(false);
      }
    });

    document.getElementById("cancelTeamEdit")?.addEventListener("click", () => {
      state.editingTeamId = "";
      state.adminTab = "teams";
      renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
    });

    document.querySelectorAll(".openTeam").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.adminActiveTeamId = btn.dataset.id;
        state.adminTab = "teams";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      });
    });

    document.querySelectorAll(".editTeam").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.editingTeamId = btn.dataset.id;
        state.adminActiveTeamId = btn.dataset.id;
        state.adminTab = "teams";
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      });
    });

    document.querySelectorAll(".delTeam").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Jamoani o'chirasizmi? A'zolarga chetlashtirish xabari yuboriladi.")) return;
        setLoading(true);
        try {
          await api(`/admin/teams/${btn.dataset.id}`, { method: "DELETE", token });
          if (state.adminActiveTeamId === btn.dataset.id) {
            state.adminActiveTeamId = "";
          }
          if (state.editingTeamId === btn.dataset.id) {
            state.editingTeamId = "";
          }
          state.adminTab = "teams";
          toast("success", "Jamoa o'chirildi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    document.getElementById("addTeamMember")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.adminActiveTeamId) return toast("error", "Avval jamoani tanlang");
      const userId = cleanText(new FormData(e.currentTarget).get("userId"));
      if (!userId) return toast("error", "Foydalanuvchini tanlang");
      setLoading(true);
      try {
        await api(`/admin/teams/${state.adminActiveTeamId}/members`, {
          method: "POST",
          token,
          body: { userId }
        });
        state.adminTab = "teams";
        toast("success", "A'zo qo'shildi");
        renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
      } catch (err) {
        toast("error", err.message);
        setLoading(false);
      }
    });

    document.querySelectorAll(".removeTeamMember").forEach((btn) => {
      btn.addEventListener("click", async () => {
        setLoading(true);
        try {
          await api(`/admin/teams/${btn.dataset.teamId}/members/${btn.dataset.userId}`, {
            method: "DELETE",
            token
          });
          state.adminTab = "teams";
          toast("success", "A'zo olib tashlandi");
          renderAdmin(state.adminUserSearch, state.adminAttemptSearch);
        } catch (err) {
          toast("error", err.message);
          setLoading(false);
        }
      });
    });

    if (autoFocusUserId && state.adminTab === "users") {
      const focusCard = document.querySelector(`[data-user-card="${autoFocusUserId}"]`);
      if (focusCard) {
        focusCard.classList.add("focus-card");
        focusCard.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => focusCard.classList.remove("focus-card"), 1800);
      }
    }
  }

  function render() {
    clearLiveSyncTimer();
    const r = route();
    renderTopbar();
    if (r.page === "register") {
      startLiveSync("register");
      return renderRegister();
    }
    if (r.page === "profile") {
      startLiveSync("profile");
      return renderProfile();
    }
    if (r.page === "test") return renderTest(r.id);
    if (r.page === "admin-login") return renderAdminLogin();
    if (r.page === "admin") {
      startLiveSync("admin");
      return renderAdmin();
    }
  }

  window.addEventListener("hashchange", render);
  window.addEventListener("DOMContentLoaded", () => {
    warmupBackend();
    if (!location.hash) {
      if (getUserToken()) location.hash = "#profile";
      else location.hash = "#register";
    } else {
      render();
    }
  });
})();


