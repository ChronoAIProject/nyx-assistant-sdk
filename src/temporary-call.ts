import { isVoiceService, type AgentIdentity } from "./agent-identity.ts";
import type { NyxIDConnection } from "./connection.ts";
import { LocalizedError } from "./i18n.ts";
import { gatherIce, openMicrophone } from "./widget-call.ts";
import { RealtimeTour, type TourBriefing } from "./realtime-tour.ts";
import { TabScreenshot } from "./tab-screenshot.ts";
import { RealtimeTools, type VoiceApplication } from "./realtime-tools.ts";
import { liveAnswer, liveOffer, LiveSession } from "./live-session.ts";
import { LiveVideo, type LiveVideoInput } from "./live-video.ts";

type Service = AgentIdentity["services"][number];

/** One WebRTC call billed through the user's exact OpenAI service connection. */
export class TemporaryCall {
  readonly #stop = new AbortController();
  readonly #audio = new Audio();
  #media?: MediaStream;
  #peer?: RTCPeerConnection;
  #deadline?: number;
  #check?: number;
  #muted = false;
  #events?: RTCDataChannel;
  #video?: LiveVideo;
  #transceiver?: RTCRtpTransceiver;
  #started = false;
  #liveProtocol = false;
  #closing?: Promise<void>;
  #closed?: (confirmed: boolean) => void;
  readonly #changed: () => void;
  readonly #warn: (error: LocalizedError) => void;
  get liveVideo(): LiveVideoInput | undefined { return this.#video; }
  get previewTrack() { return this.#video?.source ? this.#transceiver?.sender.track : null; }
  get requestingCamera() { return this.#video?.requestingCamera; }
  async toggleCamera() {
    if (!this.#video) throw new LocalizedError("videoUnavailable");
    await this.#video.toggleCamera();
  }
  readonly screenshots?: TabScreenshot;
  toggleSharing() {
    return this.screenshots?.active ? this.screenshots.stop() : this.screenshots?.share(this.#stop.signal);
  }

  readonly #connection: NyxIDConnection;
  readonly #service: Service;
  readonly #live: (muted: boolean) => void;
  readonly #caption: (id: string, speaker: string, text: string) => void;
  readonly #failed: (error: unknown) => void;
  readonly #application?: VoiceApplication;
  readonly #identity?: AgentIdentity;

  constructor(connection: NyxIDConnection, service: Service, live: (muted: boolean) => void,
    caption: (id: string, speaker: string, text: string) => void, failed: (error: unknown) => void,
    application?: VoiceApplication, identity?: AgentIdentity, sharingChanged: () => void = () => {},
    warn: (error: LocalizedError) => void = () => {}) {
    if (application?.screenshots && TabScreenshot.supported()) this.screenshots = new TabScreenshot(sharingChanged);
    this.#connection = connection;
    this.#service = service;
    this.#live = live;
    this.#caption = caption;
    this.#changed = sharingChanged;
    this.#warn = warn;
    this.#failed = error => {
      if (this.#stop.signal.aborted) return;
      this.#started = false;
      void this.end();
      failed(error);
    };
    this.#application = application;
    this.#identity = identity;
  }

  async start(dialMedia?: MediaStream) {
    try { await this.#connect(dialMedia); }
    catch (error) {
      await this.end();
      throw error;
    }
  }

  async #connect(dialMedia?: MediaStream) {
    const signal = this.#stop.signal;
    const media = this.#media = dialMedia ?? await openMicrophone(signal);
    if (signal.aborted) {
      media.getTracks().forEach(track => track.stop());
      signal.throwIfAborted();
    }
    if (typeof RTCPeerConnection === "undefined") throw new LocalizedError("voiceUnavailable");
    const pin = this.#application?.model?.()?.trim();
    const model = pin && pin !== "latest" ? pin : undefined;
    const live = this.#liveProtocol = !model || model.startsWith("gpt-live-");
    const peer = this.#peer = new RTCPeerConnection();
    for (const track of media.getAudioTracks()) {
      track.onended = () => this.#failed(new LocalizedError("microphoneUnavailable"));
      peer.addTrack(track, media);
    }
    let receiver: RTCRtpReceiver | undefined;
    peer.ontrack = ({ track, streams, receiver: remote }) => {
      if (signal.aborted || track.kind !== "audio") return;
      receiver = remote;
      this.#audio.srcObject = streams[0] ?? new MediaStream([track]);
      void this.#audio.play().catch(() => { if (!signal.aborted) this.#failed(new LocalizedError("playbackFailed")); });
    };
    peer.onconnectionstatechange = () => {
      if (!signal.aborted && peer.connectionState === "failed") this.#failed(new LocalizedError("voiceLost"));
    };
    if (live && !/^gpt-live-1(?:\.[01])?(?:-|$)/.test(model ?? "") && peer.addTransceiver) {
      try { this.#transceiver = peer.addTransceiver("video", { direction: "sendonly" }); }
      catch { /* Browsers without video negotiation can still place audio calls. */ }
    }
    const events = this.#events = peer.createDataChannel("oai-events");
    let session: LiveSession | undefined;
    let sessionId: string | undefined;
    const createResponse = (briefing?: TourBriefing): void => {
      if (signal.aborted || events.readyState !== "open") return;
      if (session) return session.continueTour(briefing);
      events.send(JSON.stringify({type: "response.create", response: briefing ? tools?.tourResponse(briefing) : undefined}));
    };
    const tour = this.#application?.guidedTour ? new RealtimeTour(createResponse, this.#application.tourBriefings) : undefined;
    signal.addEventListener("abort", () => tour?.setActive(false), {once: true});
    const tools = this.#application && this.#identity && new RealtimeTools(this.#application, this.#connection, this.#identity, signal,
      this.screenshots && (() => this.screenshots!.frame(this.#peer?.sctp?.maxMessageSize ?? 65536)), tour && (active => tour.setActive(active)));
    if (live) session = new LiveSession(events, signal, {
      caption: this.#caption, warn: this.#warn, fail: this.#failed,
      playing: () => !!receiver?.getSynchronizationSources?.().some(source =>
        performance.now() - source.timestamp < 500 && (source.audioLevel ?? 0) > 0.01),
    }, tools, tour);
    const connected = () => {
      if (signal.aborted || this.#started) return;
      this.#started = true;
      clearTimeout(this.#deadline);
      this.#check = window.setTimeout(() => void this.#checkGrant(), 15_000);
      if (session && this.#transceiver?.currentDirection === "sendonly") {
        let previous: MediaStreamTrack | null = null;
        const sender = this.#transceiver.sender;
        this.#video = new LiveVideo(sender, signal, () => {
          if (signal.aborted) return;
          if (previous !== sender.track) {
            previous = sender.track;
            session!.videoChanged(!!previous);
          }
          this.#changed();
        }, () => this.#failed(new LocalizedError("voiceLost")));
      }
      this.#live(this.#muted);
    };
    events.onopen = () => { if (!live) connected(); };
    events.onclose = events.onerror = () => {
      if (signal.aborted) this.#closed?.(false);
      else this.#failed(new LocalizedError("voiceLost"));
    };
    let greeted = false;
    events.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      try {
        const event = JSON.parse(data);
        if (signal.aborted) {
          if (event?.type === "session.closed") this.#closed?.(true);
          return;
        }
        if (session) {
          if (event?.type === "session.started") {
            if (!sessionId || event.session?.id !== sessionId) this.#failed(new LocalizedError("voiceFailed"));
            else connected();
          }
          else if (event?.type === "session.closed") this.#failed(new LocalizedError("voiceLost"));
          else if (event?.type === "error") {
            if (this.#started && event.error?.code === "responses_validation_failed")
              this.#warn(new LocalizedError("voiceToolError"));
            else this.#failed(new LocalizedError("voiceFailed"));
          } else if (this.#started && event) void session.receive(event).catch(this.#failed);
          return;
        }
        tour?.observe(event);
        if (event.type === "session.created" && this.#application?.guidedTour && !greeted) {
          greeted = true;
          events.send(JSON.stringify({type: "response.create", response: {tool_choice: "none",
            instructions: [tools?.instructions, "Opening greeting only. Introduce yourself briefly in the configured default language, invite the visitor to say Start the tour, then wait for them to speak."].filter(Boolean).join("\n")
          }}));
        }
        if (event.type === "response.done" && tools) {
          void tools.respond(event.response, out => events.send(JSON.stringify(out))).catch(error => {
            if (!signal.aborted) this.#failed(error);
          });
          return;
        }
        if (event.type === "error") { this.#failed(new LocalizedError("voiceFailed")); return; }
        if (typeof event.item_id !== "string" || typeof event.transcript !== "string") return;
        if (event.type === "conversation.item.input_audio_transcription.completed") this.#caption(event.item_id, "user", event.transcript);
        if (event.type === "response.output_audio_transcript.done") this.#caption(event.item_id, "assistant", event.transcript);
      } catch { /* Unknown provider events do not affect the media stream. */ }
    };
    const sdp = await gatherIce(peer, signal);
    signal.throwIfAborted();
    const init: RequestInit = {method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)])};
    if (live) {
      init.headers = {"Content-Type": "application/json"};
      init.body = JSON.stringify(liveOffer(model, sdp, tools, !!tour));
    } else {
      const form = new FormData();
      form.append("sdp", sdp);
      form.append("session", JSON.stringify({
        type: "realtime", model,
        instructions: tools?.instructions ?? "You are a voice assistant. Reply briefly in the language the user speaks.",
        tools: tools?.tools,
        audio: { input: { transcription: { model: "whisper-1" } } },
      }));
      init.body = form;
    }
    const response = await this.#connection.requestService(this.#service, live ? ["live", "sessions"] : ["realtime", "calls"], init);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new LocalizedError("voiceHttp", String(response.status));
    }
    let answer: string;
    if (live) {
      const result = await liveAnswer(response);
      sessionId = result.id;
      answer = result.sdp;
    } else answer = await response.text();
    signal.throwIfAborted();
    if (!/^v=0(?:\r?\n|$)/.test(answer) || answer.length > 65536) throw new LocalizedError("voiceFailed");
    this.#deadline = window.setTimeout(() => this.#failed(new LocalizedError("timeout")), 30_000);
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
  }

  async #checkGrant() {
    const signal = this.#stop.signal;
    try {
      const identity = await this.#connection.getAgentIdentity(AbortSignal.any([signal, AbortSignal.timeout(7000)]));
      signal.throwIfAborted();
      if (!identity.scopes.includes("proxy") || (this.#identity && this.#identity.credentialId !== identity.credentialId) ||
          !identity.services.some(row => row.id === this.#service.id && row.slug === this.#service.slug && isVoiceService(row, "llm-openai")))
        throw new LocalizedError("voiceAccessLost");
      this.#check = window.setTimeout(() => void this.#checkGrant(), 15_000);
    } catch { if (!signal.aborted) this.#failed(new LocalizedError("voiceAccessLost")); }
  }
  async mute(muted: boolean) {
    this.#muted = muted;
    this.#media?.getAudioTracks().forEach(track => { track.enabled = !muted; });
    this.#live(muted);
  }
  end() {
    if (this.#closing) return this.#closing;
    const events = this.#events;
    const drain = this.#liveProtocol && this.#started && events?.readyState === "open";
    const peer = this.#peer;
    this.#closing = Promise.resolve();
    this.#stop.abort();
    this.#video = undefined;
    this.screenshots?.stop();
    clearTimeout(this.#deadline);
    clearTimeout(this.#check);
    this.#media?.getTracks().forEach(track => { track.onended = null; track.stop(); });
    this.#audio.pause();
    this.#audio.srcObject = null;
    if (!drain) {
      peer?.close();
      return this.#closing;
    }
    // Stop capture immediately, but keep the data channel for Live finalization.
    this.#closing = new Promise<void>(resolve => {
      const timeout = setTimeout(() => this.#closed?.(false), 2000);
      this.#closed = confirmed => {
        this.#closed = undefined;
        clearTimeout(timeout);
        peer?.close();
        if (!confirmed) this.#warn(new LocalizedError("voiceCloseUnconfirmed"));
        resolve();
      };
      try {
        void this.#transceiver?.sender.replaceTrack(null).catch(() => this.#closed?.(false));
        events.send(JSON.stringify({type: "session.close", event_id: crypto.randomUUID()}));
      } catch { this.#closed?.(false); }
    });
    return this.#closing;
  }
}
