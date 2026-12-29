import { LocalizedError, type MessageKey, resolveLocale, translate } from "./i18n.ts";
import { AssistantHost, type Json, NyxIDConnection, z } from "./index.ts";
import { WidgetSession } from "./widget-session.ts";
import { createNyxChatService, lookupNyxReply, nyxChatConnection } from "./nyx-chat.ts";
import { BrowserAuthorization, type PreviousGrant } from "./widget-auth.ts";
import { widgetStyle } from "./widget-style.ts";
import { renderAssistantMarkdown } from "./markdown.ts";

import { isVoiceService, type AgentIdentity } from "./agent-identity.ts";
import { WidgetVoice } from "./widget-voice.ts";
export type { LiveVideoInput } from "./live-video.ts";
import { openMicrophone } from "./widget-call.ts";
import type { TourBriefings } from "./realtime-tour.ts";

import { createPageGuide, guideInstructions } from "./page-guide.ts";

const voicePreferenceKey = "nyx-assistant:voice-enabled";

type ChatMode = "text" | "voice";
type BrowserGrant = Awaited<ReturnType<BrowserAuthorization["connect"]>>;

export class NyxAssistantElement extends HTMLElement {
  #root = this.attachShadow({ mode: "open" });
  #voice: WidgetVoice;
  #voiceIdentity?: AgentIdentity;
  #identityLookup?: AbortController;
  #microphoneCheck?: AbortController;
  #host?: AssistantHost;
  #login?: { controller: AbortController; restoreOnly: boolean };
  #grant?: BrowserGrant;
  #revoking = false;
  #authorization?: BrowserAuthorization;
  #busy = false;
  #session?: WidgetSession;
  #requestedOpen?: boolean;
  #connection?: NyxIDConnection;
  #recovery?: AbortController;
  #guide?: ReturnType<typeof createPageGuide>;
  declare context: () => Json;
  declare instructions?: string;
  declare textInstructions?: string;
  declare voiceInstructions?: string;
  declare tourBriefings?: TourBriefings;
  #instructions(mode: "text" | "voice") {
    const specific = mode === "text" ? this.textInstructions ?? this.dataset.textInstructions :
      this.voiceInstructions ?? this.dataset.voiceInstructions;
    const name = mode === "text" && this.assistantName;
    return [this.#guide && guideInstructions, this.instructions ?? this.dataset.instructions, specific,
      name && "Use this literal name when identifying yourself: " + JSON.stringify(name)].filter(Boolean).join("\n");
  }
  previousGrant?: () => PreviousGrant | undefined;
  get busy() { return this.#busy; }
  get access() { return this.#host ? this.#grant?.access : undefined; }
  get host() {
    return this.#host;
  }
  get z() {
    return z;
  }

  static observedAttributes = ["lang", "data-voice", "data-assistant-name", "data-voice-name"];
  /** This widget's display name. Empty selects the localized default. */
  get assistantName() { return this.dataset.assistantName?.trim() ?? ""; }
  set assistantName(name: string) { this.dataset.assistantName = name; }
  /** Optional pronunciation. Without a display name this only affects temporary calls. */
  get voiceName() { return this.dataset.voiceName?.trim() ?? ""; }
  set voiceName(name: string) { this.dataset.voiceName = name; }
  #status?: { key: MessageKey; value?: string; diagnostic?: string };

  #locale = resolveLocale();
  #pageLanguage = new window.MutationObserver(() => this.#renderLabels());
  #languageChanged = () => this.#renderLabels();

  #text(key: MessageKey, value?: string) {
    const name = this.assistantName;
    if (name) {
      if (key === "title") return name;
      if (key === "assistant") return this.voiceName || name;
      if (key === "message") return translate(this.#locale, "namedMessage", this.voiceName || name);
      if (key === "placeholder") return translate(this.#locale, "namedMessage", name) + "…";
    }
    return translate(this.#locale, key, value);
  }
  #showStatus(key?: MessageKey, value?: string, diagnostic?: string) {
    this.#status = key && { key, value, diagnostic };
    this.#renderStatus();
  }
  #renderStatus() {
    const status = this.#status;
    const code = status?.key === "verifyCode";
    this.#el(".approval").hidden = !code;
    this.#el(".verify-code").textContent = code ? this.#text("verifyCode", status.value) : "";
    if (!code) this.#el(".verify").removeAttribute("href");
    this.#el(".status").textContent = status && !code
      ? [this.#text(status.key, status.value), status.diagnostic].filter(Boolean).join(" ")
      : "";
  }
  #showError(error: unknown, fallback: MessageKey) {
    if (error instanceof LocalizedError) this.#showStatus(error.key, error.value);
    else if (error instanceof TypeError && error.message === "Failed to fetch") this.#showStatus("network");
    else if (error instanceof DOMException && error.name === "TimeoutError") this.#showStatus("timeout");
    else this.#showStatus(fallback, undefined, error instanceof Error ? error.message : undefined);
  }
  #renderLabels() {
    this.#locale = resolveLocale(this.lang, this.ownerDocument.documentElement.lang, ...window.navigator.languages);
    this.#el(".panel").lang = this.#el(".launch").lang = this.#locale;
    if (this.#host) this.#host.language = this.#locale;
    for (const el of this.#root.querySelectorAll<HTMLElement>("[data-label]")) {
      el.textContent = this.#text(el.dataset.label as MessageKey);
    }
    for (const el of this.#root.querySelectorAll<HTMLElement>("[data-aria]")) {
      el.setAttribute("aria-label", this.#text(el.dataset.aria as MessageKey));
    }
    for (const el of [this.#el(".launch"), this.#el("#title")]) {
      if (this.assistantName) el.setAttribute("aria-label", this.#text("assistant"));
      else el.removeAttribute("aria-label");
    }
    this.#el<HTMLTextAreaElement>("textarea").placeholder = this.#text("placeholder");
    if (this.access) this.#el(".access p").textContent = this.access.services.join(this.#text("separator"));
    this.#el(".connect").textContent = this.#text(this.#optionalOpenAI ? "textChat" : "connect");
    this.#renderStatus();
    this.#voice.localize();
  }
  get voiceEnabled() { return this.dataset.voice !== "false"; }
  set voiceEnabled(enabled: boolean) { this.dataset.voice = String(enabled); }
  /** The negotiated video input for this call only. Observe nyx-state for changes. */
  get liveVideo() { return this.#voice.liveVideo; }
  attributeChangedCallback(name: string) {
    if (name === "data-voice") {
      if (this.#authorization && this.dataset.services !== "@key") {
        this.#authorization.cancel();
        void this.#release();
        this.#authorization = undefined;
        if (this.isConnected && this.dataset.storage !== "memory") void this.#connect(true);
      }
      if (!this.voiceEnabled) {
        this.#microphoneCheck?.abort();
        void this.#voice.reset();
      }
      this.#controls();
    } else this.#renderLabels();
  }

  constructor() {
    super();
    // An application may supply context before the browser upgrades this custom element.
    this.context ??= () => this.#guide?.context() ?? ({
      title: this.ownerDocument.title,
      language: this.lang || this.ownerDocument.documentElement.lang || this.#locale,
    });
    // Only the static widget shell is assigned here.
    this.#root.innerHTML = `<style>${widgetStyle}</style>
      <button class="launch" part="launcher" type="button" aria-expanded="false" aria-controls="panel"><span class="bubble" part="launcher-icon" aria-hidden="true"></span><span class="launch-label" data-label="title"></span></button>
      <section hidden id="panel" class="panel" part="panel" role="dialog" aria-labelledby="title">
        <header part="header"><h2 id="title"><span class="identity" aria-hidden="true"></span><span class="title-label" data-label="title"></span></h2>
          <button class="cancel" part="secondary-action" type="button" data-label="cancelApproval" hidden></button>
          <button class="settings-toggle" part="settings-button" type="button" aria-expanded="false" aria-controls="settings" hidden><span data-label="settings"></span></button>
          <button class="close" part="close" type="button" data-aria="close">×</button></header>
        <div id="settings" class="settings" part="settings" hidden>
          <label class="voice-preference" hidden><span data-label="enableVoice"></span><input type="checkbox" checked></label>
          <div class="access" hidden><strong data-label="services"></strong><p></p><a target="_blank" rel="noopener noreferrer" data-label="manage"></a></div>
          <button class="disconnect" part="secondary-action" type="button" data-label="disconnect" hidden></button>
        </div>
        <div class="chat" role="log" data-aria="chat" aria-live="polite"></div>
        <div class="starters" hidden><slot name="prompt"></slot></div>
        <div class="controls"><p class="status" role="status"></p>
          <div class="approval" aria-live="polite" hidden><p data-label="approvalPurpose"></p>
            <ol><li><a class="verify" data-label="openApproval" target="_blank" rel="noopener noreferrer"></a></li>
              <li class="verify-code"></li><li data-label="approvalReturn"></li></ol></div>
          <p class="connect-hint" data-label="hint"></p>
          <div class="connect-options">
            <button class="connect" part="primary-action" type="button"></button>
            <button class="connect-voice" part="secondary-action" type="button" data-label="chatWithVoice" hidden></button>
          </div>
          <form part="composer" hidden><textarea rows="1" part="input" data-aria="message" required></textarea>
            <button class="voice-toggle" type="button" part="voice-button" data-aria="voiceCall" aria-expanded="false"><span aria-hidden="true" class="wave"><i></i><i></i><i></i><i></i><i></i></span><span data-label="voiceCall"></span></button>
            <button class="send" part="primary-action send" type="submit" data-aria="send"><span class="send-label" data-label="send"></span></button></form>
          <div class="voice" hidden></div>
          <button class="resume" hidden type="button" data-label="resume"></button>
          <button class="reset" hidden type="button" data-label="reset"></button>
        </div>
      </section>`;
    this.#voice = new WidgetVoice(this.#el(".voice"), this.#el(".voice-toggle"), this.#el(".chat"), (key, value) => this.#text(key, value), () => this.#controls());
    this.#voice.onMicrophoneError = key => {
      const input = this.#el<HTMLTextAreaElement>("textarea");
      if (input.hidden) return false;
      void this.#voice.reset();
      this.#showStatus(key);
      if (!this.#el(".panel").hidden) input.focus();
      return true;
    };
    const preference = this.#el<HTMLInputElement>(".voice-preference input");
    preference.onchange = () => {
      if (!this.#canOfferVoice) return;
      try { window.localStorage.setItem(voicePreferenceKey, String(preference.checked)); }
      catch { /* The choice still applies to this widget. */ }
      if (preference.checked) void this.#checkMicrophone();
      else {
        this.#microphoneCheck?.abort();
        void this.#voice.reset();
      }
      this.#controls();
    };
    this.#renderLabels();
    this.#el(".launch").onclick = () => this.#open(this.#el(".panel").hidden);
    const prompts = this.#el<HTMLSlotElement>('slot[name="prompt"]');
    prompts.onslotchange = () => this.#controls();
    prompts.addEventListener("click", (event) => {
      const button = event.composedPath().find(node =>
        node instanceof HTMLButtonElement && node.assignedSlot === prompts);
      if (!(button instanceof HTMLButtonElement) || !this.#host || this.#busy) return;
      const input = this.#el<HTMLTextAreaElement>("textarea");
      input.value = button.dataset.prompt || button.textContent.trim();
      this.#saveView();
      this.#controls();
      input.focus();
    });
    this.#el(".close").onclick = () => this.#open(false);
    this.#el(".connect").onclick = () => this.connect("text");
    this.#el(".connect-voice").onclick = () => this.connect("voice");
    this.#el(".settings-toggle").onclick = () => this.#setSettings(this.#el(".settings").hidden);
    this.#el(".cancel").onclick = () => void this.#disconnect();
    this.#el(".disconnect").onclick = () => {
      void this.#disconnect();
    };
    this.#el("form").onsubmit = (e) => {
      e.preventDefault();
      this.#el("textarea").focus();
      void this.#send(false);
    };
    this.#el(".resume").onclick = () => {
      if (this.#host?.pendingRequestId) void this.#send(true);
      else void this.#recover();
    };
    this.#el(".reset").onclick = () => {
      if (!this.#session || !this.#connection || this.#busy ||
          !window.confirm(this.#text("confirmReset"))) return;
      const session = this.#session;
      session.save({ messages: [] });
      session.saveView(!this.#el(".panel").hidden, "");
      this.#bind(this.#connection, this.#grant, session);
    };
    this.#el("textarea").oninput = () => { this.#saveView(); this.#controls(); };
    this.#el("textarea").onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.#send(false);
      }
    };
    this.#el(".panel").onkeydown = (e) => {
      if (e.key !== "Escape") return;
      if (!this.#el(".settings").hidden) {
        this.#setSettings(false);
        this.#el(".settings-toggle").focus();
      } else if (this.getAttribute("layout") !== "embedded") this.#open(false);
    };
  }
  #el<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.#root.querySelector<T>(selector)!;
  }
  async #checkMicrophone() {
    this.#microphoneCheck?.abort();
    const check = this.#microphoneCheck = new AbortController();
    try {
      const stream = await openMicrophone(check.signal);
      stream.getTracks().forEach(track => track.stop());
      if (this.#status?.key.startsWith("microphone")) this.#showStatus();
    } catch (error) {
      if (!check.signal.aborted) this.#showError(error, "microphoneUnavailable");
    } finally {
      if (this.#microphoneCheck === check) {
        this.#microphoneCheck = undefined;
        this.#controls();
      }
    }
  }
  connectedCallback() {
    try { this.#el<HTMLInputElement>(".voice-preference input").checked = window.localStorage.getItem(voicePreferenceKey) !== "false"; }
    catch { /* Keep the in-memory preference when storage is unavailable. */ }
    this.#renderLabels();
    this.#pageLanguage.observe(this.ownerDocument.documentElement, { attributes: true, attributeFilter: ["lang"] });
    window.addEventListener("languagechange", this.#languageChanged);
    if (this.getAttribute("layout") === "embedded") {
      this.#el(".panel").hidden = false;
      this.#el(".panel").setAttribute("role", "region");
    }
    if (this.hasAttribute("data-proxy")) {
      this.bind(
        new NyxIDConnection(new URL(this.dataset.proxy || "/", location.href)),
      );
    } else {
      this.#controls();
      if (this.dataset.storage === undefined || this.dataset.storage === "local") void this.#connect(true);
    }
    window.addEventListener("storage", this.#storageChanged);
    window.addEventListener("pagehide", this.#pagehide);
    window.addEventListener("pageshow", this.#pageshow);
  }
  #storageChanged = (event: StorageEvent) => {
    if (this.#authorization?.persistent && (event.key === null || event.key === this.#authorization.credentialStorageKey)) {
      void this.#release();
      void this.#connect(true);
    }
  };
  #pagehide = () => this.#release();
  #pageshow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      this.disconnectedCallback();
      this.connectedCallback();
    }
  };
  disconnectedCallback() {
    this.#pageLanguage.disconnect();
    window.removeEventListener("languagechange", this.#languageChanged);
    window.removeEventListener("storage", this.#storageChanged);
    window.removeEventListener("pagehide", this.#pagehide);
    window.removeEventListener("pageshow", this.#pageshow);
    this.#release();
  }
  #release() {
    const revoke = this.#revoking ? undefined : this.#grant?.revoke;
    this.#grant = undefined;
    this.#revoking = false;
    const persistent = this.#authorization?.persistent;
    return this.#clearView().then(() => persistent ? undefined : revoke?.()).catch(() => {
      if (!this.#host)
        this.#showStatus("verifyRevoke");
    });
  }
  #clearView() {
    this.#identityLookup?.abort();
    this.#voiceIdentity = undefined;
    this.#microphoneCheck?.abort();
    const released = this.#voice.setConnection();
    this.#recovery?.abort();
    this.#session = undefined;
    this.#connection = undefined;
    this.#login?.controller.abort();
    this.#login = undefined;
    this.#host?.dispose();
    this.#host = undefined;
    this.#guide = undefined;
    this.#busy = false;
    this.#setSettings(false);
    this.#el(".access").hidden = true;
    this.#el(".access p").textContent = "";
    this.#el(".access a").removeAttribute("href");
    this.#el(".chat").replaceChildren();
    this.#el<HTMLTextAreaElement>("textarea").value = "";
    this.#showStatus();
    this.#controls();
    return released;
  }
  /** Bind a credential-bound connection on login or identity change. */
  bind(connection: NyxIDConnection) {
    this.#bind(connection);
  }
  #bind(connection: NyxIDConnection, grant?: BrowserGrant, session?: WidgetSession) {
    if (grant && grant === this.#grant) this.#clearView();
    else void this.#release();
    this.#connection = connection;
    this.#session = session;
    if (session) {
      const embedded = this.getAttribute("layout") === "embedded";
      const open = this.#requestedOpen ?? session.view?.open ?? false;
      this.#el<HTMLTextAreaElement>("textarea").value = session.view?.draft ?? "";
      if (!embedded) this.#setOpen(open);
      if (this.#requestedOpen !== undefined) this.#saveView();
    }
    this.#requestedOpen = undefined;
    const host = new AssistantHost(createNyxChatService(connection, {
      service: nyxChatConnection(grant?.identity), instructions: () => this.#instructions("text"),
      checkpoint: (requestId, response) => {
        if (session && this.#session === session) session.save({ ...session.state, pending: { requestId, ...response } });
      },
    }), () => this.context(), session?.state.conversation);
    for (const message of session?.state.messages ?? []) this.#message(message.text, message.user);
    host.language = this.#locale;
    this.#host = host;
    const pageGuide = this.hasAttribute("data-page-guide") && this.dataset.pageGuide !== "false";
    if (pageGuide) this.#guide = createPageGuide(this.ownerDocument, host);
    this.#grant = grant;
    this.#voiceIdentity = grant?.identity;
    if (!grant && connection.hasAgentKey) {
      const lookup = this.#identityLookup = new AbortController();
      void connection.getAgentIdentity(lookup.signal).then(identity => {
        if (lookup.signal.aborted) return;
        this.#voiceIdentity = identity;
        this.#controls();
      }).catch(() => { /* Text remains available when the bound key cannot be verified. */ });
    }
    const widget = this;
    this.#voice.setConnection(connection, grant?.access.managementUrl, grant ? this.#voiceService : "auto",
      { host, get name() { return widget.voiceName || widget.assistantName; },
        get displayName() { return widget.assistantName; },
        captureAfter: this.dataset.voiceScreenshotAfter ?? (pageGuide ? "show_scene" : undefined),
        guidedTour: this.dataset.voiceTour === undefined ? pageGuide : this.dataset.voiceTour === "true",
        tourBriefings: signal => (this.tourBriefings ?? this.#guide?.briefings)?.(signal) ?? (() => undefined),
        screenshots: this.dataset.voiceScreenshot === undefined ? pageGuide : this.dataset.voiceScreenshot === "true",
        instructions: () => this.#instructions("voice"), model: () => this.dataset.voiceModel });
    if (grant) {
      this.#el(".access p").textContent = grant.access.services.join(this.#text("separator"));
      this.#el<HTMLAnchorElement>(".access a").href = grant.access.managementUrl;
      this.#el(".access").hidden = false;
    }
    this.#controls();
    this.dispatchEvent(
      new CustomEvent("nyx-ready", {
        bubbles: true,
        composed: true,
        detail: { host, z },
      }),
    );
  }
  get #baseServices() {
    return (this.dataset.services ?? "llm-nyx,chrono-llm-public").split(",").map(s => s.trim()).filter(Boolean);
  }
  get #voiceService() {
    if (this.dataset.services === "@key") return "auto";
    return this.#baseServices.includes("nyxbot-voice") ? "nyxbot-voice" : "llm-openai";
  }
  get #canOfferVoice() {
    const identity = this.#voiceIdentity;
    const provider = this.#grant ? this.#voiceService : "auto";
    return this.voiceEnabled && !!identity?.scopes.includes("proxy") &&
      identity.services.some(service => isVoiceService(service, provider));
  }
  get #optionalOpenAI() {
    return this.voiceEnabled && this.#voiceService === "llm-openai" && !this.#baseServices.includes("llm-openai");
  }
  #createFlow(mode?: ChatMode) {
    let storage: Storage | undefined;
    let credentialStorage: Storage | null | undefined;
    if (this.dataset.storage === "local") credentialStorage = localStorage;
    else if (this.dataset.storage !== undefined) credentialStorage = null;
    try { storage = sessionStorage; } catch { /* Storage is optional for this visit. */ }
    const voiceService = this.#voiceService;
    const services = voiceService === "auto" ? "@key" : this.#baseServices.filter(s => s !== "nyxbot-voice");
    const optionalOpenAI = this.#optionalOpenAI && mode !== "text";
    if (services !== "@key" && this.voiceEnabled && !this.#optionalOpenAI) services.push(voiceService);
    return new BrowserAuthorization({
      language: this.#locale,
      base: this.dataset.nyxid, verificationOrigin: this.dataset.verificationOrigin,
      services, optionalOpenAI, preselectOpenAI: mode === "voice", storage, credentialStorage,
      acceptLegacyVoiceCatalog: optionalOpenAI && this.dataset.services === undefined,
      previousGrant: this.#optionalOpenAI && mode === "text" ? undefined : this.previousGrant,
      storageScope: this.dataset.storageScope,
      ownerId: this.dataset.ownerId, ownerType: this.dataset.ownerId ? "personal" : undefined,
      catalogServices: this.dataset.catalogServices?.split(","),
      clientLabel: location.hostname,
      keySource: (this.dataset.keySource ?? (services === "@key" ? "existing" : "new")) === "new" ? "new" : "existing",
    });
  }
  /** Open the connection choices, or start the mode the visitor selected. */
  connect(mode?: ChatMode) {
    this.#open(true);
    if (this.#optionalOpenAI && !mode) return;
    void this.#connect(false, this.#optionalOpenAI ? mode : undefined);
  }
  async #connect(restoreOnly = false, mode?: ChatMode) {
    if (this.#host || this.#grant) return;
    if (this.#login) {
      if (restoreOnly || !this.#login.restoreOnly) return;
      this.#login.controller.abort();
    }
    const controller = new AbortController();
    const login = { controller, restoreOnly };
    const { signal } = controller;
    this.#login = login;
    this.#controls();
    this.#showStatus("connecting");
    try {
      let flow = this.#createFlow(mode);
      let modeKey: string | undefined;
      if (this.#optionalOpenAI) {
        const text = mode === "text" ? flow : this.#createFlow("text");
        modeKey = text.credentialStorageKey + ":mode";
        if (restoreOnly && text.hasSavedGrant) {
          let preferText = !flow.hasSavedGrant;
          try { preferText ||= sessionStorage.getItem(modeKey) === "text"; } catch { /* Tab storage is optional. */ }
          if (preferText) flow = text;
        }
      }
      this.#authorization = flow;
      let grant = restoreOnly ? await flow.restore(signal) : undefined;
      if (!grant && !login.restoreOnly && !signal.aborted) grant = await flow.connect(signal,
        (url, code) => {
          const link = this.#el<HTMLAnchorElement>(".verify");
          link.href = url.href;
          this.#showStatus("verifyCode", code);
          this.#controls();
        },
      );
      if (signal.aborted) {
        if (!flow.persistent) await grant?.revoke();
        return;
      }
      if (!grant) {
        this.#showStatus();
        return;
      }
      if (mode && modeKey && flow.persistent) {
        try { sessionStorage.setItem(modeKey, mode); } catch { /* The current connection still owns the mode. */ }
      }
      const session = this.dataset.session && new WidgetSession(this.dataset.session, flow.credentialStorageKey, grant.credentialId);
      this.#bind(grant.connection, grant, session || undefined);
      if (mode === "voice" && !this.#canOfferVoice) this.#showStatus("voiceUnavailableChat");
      if (session && session.state.pending) {
        this.dispatchEvent(new Event("nyx-recovery"));
        if (session.state.pending.id) void this.#recover();
        else this.#showStatus("missingResponse");
      }
      if (!login.restoreOnly && !this.#el(".panel").hidden) this.#el(this.#el("textarea").hidden ? ".voice-toggle" : "textarea").focus();
    } catch (error) {
      if (!signal.aborted)
        this.#showError(error, "connectFailed");
    } finally {
      if (this.#login === login) {
        this.#login = undefined;
        this.#controls();
      }
    }
  }
  async #disconnect() {
    const revoke = this.#grant?.revoke;
    if (this.#revoking || (!revoke && this.#login?.restoreOnly !== false)) return;
    this.#authorization?.cancel();
    if (!revoke) {
      void this.#release();
      this.#el(".connect").focus();
      return;
    }
    this.#revoking = true;
    const voiceEnded = this.#clearView();
    this.#showStatus("revoking");
    let failed = false;
    try {
      await voiceEnded;
      await revoke();
    } catch {
      failed = true;
    }
    if (this.#grant?.revoke !== revoke) return;
    this.#revoking = false;
    if (!failed) this.#grant = undefined;
    this.#showStatus(failed ? "revokeFailed" : undefined);
    this.#controls();
    if (failed) this.#setSettings(true);
    if (!this.#el(".panel").hidden) this.#el(failed ? ".disconnect" : ".connect").focus();
  }
  #controls() {
    this.dispatchEvent(new Event("nyx-state"));
    const pending = Boolean(this.#host?.pendingRequestId || this.#session?.state.pending);
    const waitingForApproval = this.#login?.restoreOnly === false;
    const disconnect = this.#el<HTMLButtonElement>(".disconnect");
    const hideConnect = Boolean(this.#host || this.#login || this.#grant);
    this.#el(".connect-options").hidden = hideConnect;
    this.#el(".connect").hidden = hideConnect;
    this.#el(".connect").textContent = this.#text(this.#optionalOpenAI ? "textChat" : "connect");
    this.#el(".connect-voice").hidden = hideConnect || !this.#optionalOpenAI;
    const textarea = this.#el<HTMLTextAreaElement>("textarea");
    const voiceOnly = this.voiceEnabled && this.#grant?.access.services.length === 1 &&
      ["llm-openai", "nyxbot-voice"].includes(this.#grant.access.services[0]!);
    textarea.hidden = Boolean(voiceOnly);
    const hasDraft = !voiceOnly && Boolean(textarea.value.trim());
    const canOfferVoice = this.#canOfferVoice;
    const allowCalls = canOfferVoice && this.#el<HTMLInputElement>(".voice-preference input").checked;
    this.#el<HTMLButtonElement>(".voice-toggle").disabled = !!this.#microphoneCheck && !this.#microphoneCheck.signal.aborted;
    this.#el(".voice-preference").hidden = !canOfferVoice;
    if (this.#voice.open && this.#status?.key.startsWith("microphone")) this.#showStatus();
    const offerVoice = allowCalls && !hasDraft && !this.#busy && !pending;
    this.#el(".voice-toggle").hidden = !offerVoice;
    this.#el(".send").hidden = offerVoice;
    this.#el(".voice").hidden = !this.voiceEnabled || !this.#voice.open;
    this.#el(".connect-hint").hidden = this.#el(".connect").hidden;
    this.#el(".cancel").hidden = !waitingForApproval;
    const hasSettings = !!this.#grant || canOfferVoice;
    this.#el(".settings-toggle").hidden = !hasSettings;
    if (!hasSettings) this.#setSettings(false);
    disconnect.hidden = !this.#grant;
    disconnect.disabled = this.#revoking;
    this.#el("form").hidden = !this.#host || this.#voice.open || Boolean(voiceOnly && !allowCalls);
    this.#el(".panel").toggleAttribute("data-connected", Boolean(this.#host));
    this.#el(".starters").hidden = !!voiceOnly || !this.#host || this.#voice.open || this.#busy || pending ||
      this.#el(".chat").childElementCount > 0 ||
      !this.#el<HTMLSlotElement>('slot[name="prompt"]').assignedElements().length;
    this.#el<HTMLButtonElement>(".send").disabled = !hasDraft || this.#busy || pending;
    this.#el(".resume").hidden = this.#busy || !(this.#host?.pendingRequestId || this.#session?.state.pending?.id);
    this.#el(".reset").hidden = this.#busy || !this.#session?.state.messages.length;
  }
  #saveView() {
    this.#session?.saveView(!this.#el(".panel").hidden, this.#el<HTMLTextAreaElement>("textarea").value);
  }
  #setSettings(open: boolean) {
    this.#el(".settings").hidden = !open;
    this.#el(".settings-toggle").setAttribute("aria-expanded", String(open));
  }
  #setOpen(open: boolean) {
    if (!open) this.#setSettings(false);
    this.#el(".panel").hidden = !open;
    const launch = this.#el(".launch");
    launch.hidden = open && this.getAttribute("layout") !== "anchored";
    launch.setAttribute("aria-expanded", String(open));
  }
  #open(open: boolean) {
    if (!open) this.#voice.stopVideo();
    this.#setOpen(open);
    if (this.#session) this.#saveView();
    else this.#requestedOpen = open;
    let focus = ".connect";
    if (this.#host) focus = this.#el("textarea").hidden ? ".voice-toggle" : "textarea";
    else if (this.#login || this.#revoking) focus = ".close";
    else if (this.#grant) focus = ".settings-toggle";
    this.#el(open ? focus : ".launch").focus();
  }
  #message(text: string, isUser: boolean) {
    const chat = this.#el(".chat");
    const follow = isUser || chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 4;
    const message = document.createElement(isUser ? "p" : "div");
    message.className = isUser ? "msg user" : "msg markdown";
    message.setAttribute("role", "group");
    const speaker = isUser ? "you" : "assistant";
    message.dataset.aria = speaker;
    message.setAttribute("aria-label", this.#text(speaker));
    if (isUser) message.textContent = text;
    else {
      try {
        message.append(renderAssistantMarkdown(text, this.#text("image")));
      } catch {
        // A rendering failure must still leave the confirmed source readable.
        message.classList.remove("markdown");
        message.style.whiteSpace = "pre-wrap";
        message.textContent = text;
      }
    }
    chat.append(message);
    if (isUser) chat.scrollTop = chat.scrollHeight;
    else if (follow) chat.scrollTop += message.getBoundingClientRect().top - chat.getBoundingClientRect().top;
  }
  async #recover() {
    const session = this.#session, pending = session?.state.pending;
    if (this.#busy || !this.#connection || !session || !pending?.id || !pending.conversationId) return;
    const controller = new AbortController();
    this.#recovery = controller;
    this.#busy = true;
    this.#controls();
    try {
      const reply = await lookupNyxReply(this.#connection, pending, { id: pending.id, conversationId: pending.conversationId }, controller.signal, nyxChatConnection(this.#grant?.identity));
      if (controller.signal.aborted) return;
      if (reply.type !== "answer") throw new LocalizedError("previousAction");
      session.message(reply.text, false, reply.conversationId);
      this.#bind(this.#connection, this.#grant, session);
      this.dispatchEvent(new CustomEvent("nyx-answer", { detail: reply.text }));
    } catch (error) {
      if (!controller.signal.aborted) this.#showError(error, "recoverFailed");
    } finally {
      if (this.#session === session) { this.#busy = false; this.#controls(); }
    }
  }
  /** Use the same composer and transcript for an explicit host action. */
  sendMessage(text: string) {
    return this.#send(false, text);
  }
  async #send(resume: boolean, supplied?: string) {
    const host = this.#host,
      input = this.#el<HTMLTextAreaElement>("textarea");
    if (!host || this.#busy || Boolean(host.pendingRequestId) !== resume)
      return;
    const text = (supplied ?? input.value).trim();
    if (!resume && this.#session?.state.pending) return;
    if (!resume) {
      if (!text) return;
      try {
        this.#session?.message(text, true, host.conversationId);
      } catch {
        this.#showStatus("saveChatFailed");
        return;
      }
      this.#message(text, true);
      if (supplied === undefined) { input.value = ""; this.#saveView(); }
    }
    this.#busy = true;
    this.#controls();
    this.#showStatus(resume ? "recovering" : "waiting");
    try {
      const answer = await (resume ? host.resume() : host.send(text));
      if (host !== this.#host) return;
      this.#showStatus();
      this.#session?.message(answer, false, host.conversationId);
      this.#message(answer, false);
      this.dispatchEvent(new CustomEvent("nyx-answer", { detail: answer }));
    } catch (error) {
      if (host === this.#host)
        this.#showError(error, "requestFailed");
    } finally {
      if (host === this.#host) {
        this.#busy = false;
        this.#controls();
      }
    }
  }
}
