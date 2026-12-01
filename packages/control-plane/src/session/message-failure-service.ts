import type { SandboxEvent } from "@open-inspect/shared/types/sandbox-events";
import type { Logger } from "../logger";
import type { BackgroundTasks } from "../platform-ports";
import type { CallbackNotificationService } from "./callback-notification-service";
import type { MessageRepository, RecordedMessageCompletion } from "./message-repository";
import type { SessionMessenger } from "./messenger";

type UserMessageEvent = Extract<SandboxEvent, { type: "user_message" }>;

export interface RecordedMessageFailure {
  event: Extract<SandboxEvent, { type: "execution_complete" }>;
  completion: RecordedMessageCompletion;
  /** Recorded with the failure for a prompt that never started; see `record`. */
  userMessageEvent?: UserMessageEvent;
}

/** One failure policy for queued, timed-out, cancelled, and budget-stopped work. */
export class MessageFailureService {
  constructor(
    private readonly backgroundTasks: BackgroundTasks,
    private readonly log: Logger,
    private readonly repository: MessageRepository,
    private readonly messenger: SessionMessenger,
    private readonly callbacks: CallbackNotificationService,
    private readonly projectTerminalMessage: (
      messageId: string,
      messageCreatedAt: number,
      completedAt: number
    ) => Promise<void>
  ) {}

  /** Record synchronously so a caller can include its stop fence in the same transaction. */
  record(
    messageId: string,
    error: string,
    completedAt: number,
    expectedStatus: "pending" | "processing",
    userMessageEvent?: UserMessageEvent
  ): RecordedMessageFailure | null {
    const event: RecordedMessageFailure["event"] = {
      type: "execution_complete",
      messageId,
      success: false,
      error,
      sandboxId: "",
      timestamp: completedAt / 1000,
    };
    const completion = userMessageEvent
      ? this.repository.recordMessageCompletion(
          event,
          completedAt,
          expectedStatus,
          userMessageEvent
        )
      : this.repository.recordMessageCompletion(event, completedAt, expectedStatus);
    if (!completion) return null;
    return userMessageEvent ? { event, completion, userMessageEvent } : { event, completion };
  }

  /** Publish only after the transaction containing record() has committed. */
  deliver({ event, completion, userMessageEvent }: RecordedMessageFailure): void {
    // Ahead of the completion, in the order the timeline stores them.
    if (userMessageEvent) {
      this.messenger.broadcast({ type: "sandbox_event", event: userMessageEvent });
    }
    this.backgroundTasks.submit(
      () =>
        this.projectTerminalMessage(
          completion.messageId,
          completion.messageCreatedAt,
          completion.completedAt
        )
          .catch((error) => {
            this.log.error("terminal_message.projection_failed", {
              message_id: completion.messageId,
              error,
            });
          })
          .then(() => this.messenger.broadcast({ type: "sandbox_event", event })),
      { name: "terminal_message.project", context: { message_id: completion.messageId } }
    );
    this.backgroundTasks.submit(
      () => this.callbacks.notifyComplete(completion.messageId, false, event.error),
      { name: "callback.notify_complete", context: { message_id: completion.messageId } }
    );
  }
}
