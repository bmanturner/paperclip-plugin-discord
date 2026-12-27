import type { PluginContext } from "@paperclipai/plugin-sdk";
import { discordFetch, type DiscordEmbed, type DiscordComponent, type DiscordMessage } from "./discord-api.js";
import { withRetry } from "./retry.js";

export interface PlatformAdapter {
  sendText(channelId: string, text: string): Promise<string | null>;
  sendButtons(
    channelId: string,
    embeds: DiscordEmbed[],
    components: DiscordComponent[],
  ): Promise<string | null>;
  editMessage(
    channelId: string,
    messageId: string,
    message: DiscordMessage,
  ): Promise<boolean>;
  formatAgentLabel(agentName: string): string;
  formatMention(userId: string): string;
  formatCodeBlock(text: string, language?: string): string;
}

export class DiscordAdapter implements PlatformAdapter {
  constructor(
    private ctx: PluginContext,
    private token: string,
  ) {}

  async sendText(channelId: string, text: string): Promise<string | null> {
    try {
      const response = await withRetry(() =>
        // Through discordFetch, so the community kill switch's gate covers it.
        discordFetch(this.ctx, this.token, `/channels/${channelId}/messages`, {
          method: "POST",
          body: { content: text },
        }),
      );

      if (!response.ok) {
        const body = await response.text();
        this.ctx.logger.warn("sendText failed", {
          status: response.status,
          body,
          channelId,
        });
        return null;
      }

      const data = (await response.json()) as { id: string };
      return data.id;
    } catch (error) {
      this.ctx.logger.error("sendText error", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async sendButtons(
    channelId: string,
    embeds: DiscordEmbed[],
    components: DiscordComponent[],
  ): Promise<string | null> {
    try {
      const response = await withRetry(() =>
        discordFetch(this.ctx, this.token, `/channels/${channelId}/messages`, {
          method: "POST",
          body: { embeds, components },
        }),
      );

      if (!response.ok) {
        const body = await response.text();
        this.ctx.logger.warn("sendButtons failed", {
          status: response.status,
          body,
          channelId,
        });
        return null;
      }

      const data = (await response.json()) as { id: string };
      return data.id;
    } catch (error) {
      this.ctx.logger.error("sendButtons error", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async editMessage(
    channelId: string,
    messageId: string,
    message: DiscordMessage,
  ): Promise<boolean> {
    try {
      const response = await withRetry(() =>
        discordFetch(this.ctx, this.token, `/channels/${channelId}/messages/${messageId}`, {
          method: "PATCH",
          body: {
            content: message.content,
            embeds: message.embeds,
            components: message.components,
          },
        }),
      );

      if (!response.ok) {
        const body = await response.text();
        this.ctx.logger.warn("editMessage failed", {
          status: response.status,
          body,
          channelId,
          messageId,
        });
        return false;
      }

      return true;
    } catch (error) {
      this.ctx.logger.error("editMessage error", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  formatAgentLabel(agentName: string): string {
    return `**[${agentName}]**`;
  }

  formatMention(userId: string): string {
    return `<@${userId}>`;
  }

  formatCodeBlock(text: string, language?: string): string {
    const lang = language ?? "";
    return `\`\`\`${lang}\n${text}\n\`\`\``;
  }
}
