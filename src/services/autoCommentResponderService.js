const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const db = require('./db');
const auth = require('./auth');
const youtubeService = require('./youtube');
const geminiService = require('./geminiService');

const CONFIG_FILE = path.join(__dirname, '../../data/comment_responder_config.json');
const HISTORY_FILE = path.join(__dirname, '../../data/comment_reply_history.json');
const LOGS_FILE = path.join(__dirname, '../../data/comment_reply_logs.json');

const DEFAULT_CONFIG = {
  enabled: true,
  checkIntervalMinutes: 5,        // Scan channel comments every 5 mins
  maxRepliesPerCycle: 5,          // Avoid burning quota (comments.insert is 50 quota units)
  dailyLimit: 40,                 // Max auto-replies in 24 hours
  freeFireTrained: true,          // Use Free Fire specialized persona & knowledge
  streamerName: 'MOHIT-M07',
  streamerHandle: '@mohitm07liveee',
  guildName: 'MOHIT ARMY',
  defaultLanguage: 'Hinglish',
  autoHeart: false,
  skipOwnComments: true,
  keywords: {
    uid: "Bhai Mohit ki Free Fire UID: MOHIT-M07 (Guild: MOHIT ARMY) hai! Request send kar dena bhai! 🎮🔥",
    sensi: "🎯 Headshot Sensitivity: General 98, Red Dot 95, 2X 90, 4X 85, Sniper 70, DPI 440! Try karke feedback dena bhai! ⚡",
    custom: "🔥 Custom Room agle live stream par banega! Stream roz sham ko live hoti hai, notification on rakho! 🏆",
    giveaway: "🎁 Weekly giveaway aur redeem codes live stream par aate hain bhai! Active rehna channel pe! 💎",
    specs: "🖥️ PC Specs: RTX 4070, i7 / Ryzen 7, 32GB RAM, Ultra settings pe game chalta hai! 🚀"
  }
};

class AutoCommentResponderService extends EventEmitter {
  constructor() {
    super();
    this.config = this.loadConfig();
    this.repliedCommentIds = this.loadHistory();
    this.replyLogs = this.loadLogs();
    this.intervalTimer = null;
    this.isProcessing = false;
    this.stats = {
      totalReplied: this.repliedCommentIds.size,
      lastRunAt: null,
      lastError: null,
      todayCount: 0,
      todayDate: this.getTodayDate()
    };
  }

  getTodayDate() {
    return new Date().toLocaleDateString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
  }

  loadConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
        return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
      }
    } catch (e) {
      console.error('[CommentResponder] Error loading config:', e.message);
    }
    return { ...DEFAULT_CONFIG };
  }

  saveConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
    try {
      const dir = path.dirname(CONFIG_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(this.config, null, 2));
    } catch (e) {
      console.error('[CommentResponder] Error saving config:', e.message);
    }
    return this.config;
  }

  loadHistory() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          return new Set(list);
        }
      }
    } catch (e) {
      console.error('[CommentResponder] Error loading reply history:', e.message);
    }
    return new Set();
  }

  saveHistory() {
    try {
      const dir = path.dirname(HISTORY_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // Keep recent 1000 comments to prevent unbounded growth
      const arr = Array.from(this.repliedCommentIds).slice(-1000);
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(arr, null, 2));
    } catch (e) {
      console.error('[CommentResponder] Error saving reply history:', e.message);
    }
  }

  loadLogs() {
    try {
      if (fs.existsSync(LOGS_FILE)) {
        const raw = fs.readFileSync(LOGS_FILE, 'utf8');
        const list = JSON.parse(raw);
        if (Array.isArray(list)) return list;
      }
    } catch (e) {
      console.error('[CommentResponder] Error loading reply logs:', e.message);
    }
    return [];
  }

  saveLogs() {
    try {
      const dir = path.dirname(LOGS_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // Keep last 150 detailed reply cards
      const arr = this.replyLogs.slice(-150);
      fs.writeFileSync(LOGS_FILE, JSON.stringify(arr, null, 2));
    } catch (e) {
      console.error('[CommentResponder] Error saving reply logs:', e.message);
    }
  }

  getLogs() {
    return this.replyLogs.slice().reverse();
  }

  getConfig() {
    return {
      ...this.config,
      stats: {
        ...this.stats,
        totalReplied: this.repliedCommentIds.size
      }
    };
  }

  updateConfig(updates) {
    const updated = this.saveConfig(updates);
    if (this.config.enabled && !this.intervalTimer) {
      this.start();
    } else if (!this.config.enabled && this.intervalTimer) {
      this.stop();
    }
    return this.getConfig();
  }

  start() {
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    const intervalMs = Math.max(2, this.config.checkIntervalMinutes || 5) * 60 * 1000;
    
    console.log(`[CommentResponder] Starting Auto-Comment responder. Cycle: ${this.config.checkIntervalMinutes} mins`);
    // Run an initial check after 10 seconds
    setTimeout(() => this.processChannelComments().catch(() => {}), 10000);

    this.intervalTimer = setInterval(() => {
      this.processChannelComments().catch(() => {});
    }, intervalMs);
  }

  stop() {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    console.log('[CommentResponder] Auto-Comment responder stopped.');
  }

  /**
   * Main scan & reply routine
   */
  async processChannelComments() {
    if (!this.config.enabled || this.isProcessing) return;

    const authClient = auth.getOAuthClient();
    if (!authClient || !authClient.credentials || !authClient.credentials.access_token) {
      return;
    }

    const today = this.getTodayDate();
    if (this.stats.todayDate !== today) {
      this.stats.todayDate = today;
      this.stats.todayCount = 0;
    }

    if (this.stats.todayCount >= (this.config.dailyLimit || 40)) {
      console.log(`[CommentResponder] Daily limit of ${this.config.dailyLimit} reached. Skipping cycle.`);
      return;
    }

    this.isProcessing = true;
    this.stats.lastRunAt = new Date().toISOString();

    try {
      const channelInfo = db.getChannelInfo() || {};
      const channelId = channelInfo.id;
      if (!channelId) {
        this.isProcessing = false;
        return;
      }

      const threads = await youtubeService.fetchCommentThreads(authClient, {
        channelId: channelId,
        maxResults: 20,
        order: 'time'
      });

      let repliedThisCycle = 0;
      const myChannelTitle = (channelInfo.title || 'MOHIT-M07').toLowerCase();
      const myCustomUrl = (channelInfo.customUrl || '').replace(/^@+/, '').toLowerCase();

      for (const thread of threads) {
        if (repliedThisCycle >= (this.config.maxRepliesPerCycle || 5)) break;
        if (this.stats.todayCount >= (this.config.dailyLimit || 40)) break;

        const topComment = thread.snippet?.topLevelComment;
        if (!topComment) continue;

        const commentId = topComment.id;
        if (this.repliedCommentIds.has(commentId)) continue;

        const snippet = topComment.snippet || {};
        const authorName = snippet.authorDisplayName || 'Viewer';
        const authorChannelId = snippet.authorChannelId?.value || '';
        const commentText = snippet.textDisplay || snippet.textOriginal || '';

        // 1. Skip if it's streamer's own comment
        if (authorChannelId === channelId) {
          this.repliedCommentIds.add(commentId);
          continue;
        }

        const lowerAuthor = authorName.toLowerCase();
        if (lowerAuthor.includes(myChannelTitle) || (myCustomUrl && lowerAuthor.includes(myCustomUrl))) {
          this.repliedCommentIds.add(commentId);
          continue;
        }

        // 2. Check if already has replies from the channel
        const totalReplyCount = thread.snippet?.totalReplyCount || 0;
        let hasOurReply = false;
        if (totalReplyCount > 0 && thread.replies?.comments) {
          for (const rep of thread.replies.comments) {
            if (rep.snippet?.authorChannelId?.value === channelId) {
              hasOurReply = true;
              break;
            }
          }
        }

        if (hasOurReply) {
          this.repliedCommentIds.add(commentId);
          continue;
        }

        // 3. Generate Free Fire / Humanized Gaming Reply
        const replyText = await this.generateSmartCommentReply(authorName, commentText);
        if (!replyText) {
          continue;
        }

        // 4. Post Reply via comments.insert
        try {
          await youtubeService.replyToComment(authClient, commentId, replyText);
          
          this.repliedCommentIds.add(commentId);
          this.saveHistory();

          const logItem = {
            id: commentId,
            author: authorName,
            original: commentText,
            reply: replyText,
            videoTitle: snippet.videoTitle || 'YouTube Video/Short',
            publishedAt: snippet.publishedAt || new Date().toISOString(),
            repliedAt: new Date().toISOString()
          };
          this.replyLogs.push(logItem);
          this.saveLogs();

          repliedThisCycle++;
          this.stats.todayCount++;
          this.stats.totalReplied++;

          db.addLog({
            type: 'system',
            message: `🤖 Auto-Replied to comment by @${authorName}: "${replyText}"`
          });

          this.emit('commentReplied', logItem);

          // Wait 3 seconds between replies to stay natural & safe
          await new Promise(r => setTimeout(r, 3000));
        } catch (postErr) {
          console.error(`[CommentResponder] Failed to post reply to comment ${commentId}:`, postErr.message);
          this.stats.lastError = postErr.message;
          break; // Stop cycle if quota hit or auth error
        }
      }

    } catch (cycleErr) {
      console.error('[CommentResponder] Error in comment processing cycle:', cycleErr.message);
      this.stats.lastError = cycleErr.message;
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Generates a fully trained, humanized Free Fire gamer reply
   */
  async generateSmartCommentReply(authorName, commentText) {
    const cleanAuthor = String(authorName || 'bhai').replace(/^@+/, '').trim();
    const textLower = commentText.toLowerCase().trim();

    // Direct Free Fire keyword handlers for high accuracy
    const kw = this.config.keywords || {};
    if (/\b(uid|ff\s*id|game\s*id|player\s*id|id\s*bhejo)\b/i.test(textLower)) {
      return `@${cleanAuthor} ${kw.uid || DEFAULT_CONFIG.keywords.uid}`;
    }
    if (/\b(sensi|sensitivity|setting|dpi|hud|fire\s*button)\b/i.test(textLower)) {
      return `@${cleanAuthor} ${kw.sensi || DEFAULT_CONFIG.keywords.sensi}`;
    }
    if (/\b(custom|room|pass|password|1v1|room\s*bana)\b/i.test(textLower)) {
      return `@${cleanAuthor} ${kw.custom || DEFAULT_CONFIG.keywords.custom}`;
    }
    if (/\b(giveaway|redeem|airdrop|topup|diamond|diamonds)\b/i.test(textLower)) {
      return `@${cleanAuthor} ${kw.giveaway || DEFAULT_CONFIG.keywords.giveaway}`;
    }
    if (/\b(specs|pc|processor|gpu|rtx|ram)\b/i.test(textLower)) {
      return `@${cleanAuthor} ${kw.specs || DEFAULT_CONFIG.keywords.specs}`;
    }

    // Try Gemini AI for 100% humanized, context-aware reply
    const apiKey = geminiService.getApiKey();
    if (apiKey) {
      try {
        const streamer = this.config.streamerName || 'MOHIT-M07';
        const prompt = `You are ${streamer}, a popular Free Fire YouTube streamer and gamer (@mohitm07liveee, Guild: MOHIT ARMY).
A viewer commented on your YouTube video:
Viewer: "${commentText}"
Viewer Name: "${cleanAuthor}"

Write a super friendly, natural, short humanized reply (1 short sentence, max 130 characters) in natural Indian Hinglish gamer slang.
Rules:
- Sound like a real streamer talking to a brother/fan (use "bhai", "bro", "shukriya", "love you bhai", or relevant FF slang).
- Tag the user at the start like "@${cleanAuthor} ..."
- Keep it hyped and welcoming. No corporate speak. No hashtags.`;

        const aiResponse = await geminiService.generateText(prompt, null, {
          temperature: 0.75,
          maxOutputTokens: 80
        });

        if (aiResponse) {
          let cleaned = aiResponse.replace(/^["']|["']$/g, '').trim();
          if (!cleaned.startsWith('@')) {
            cleaned = `@${cleanAuthor} ${cleaned}`;
          }
          return cleaned.slice(0, 180);
        }
      } catch (geminiErr) {
        console.warn('[CommentResponder] Gemini generation error, using fallback template:', geminiErr.message);
      }
    }

    // Natural Gamer Fallback Templates
    const fallbacks = [
      `@${cleanAuthor} Thanks for the support bhai! ❤️ Like aur share karte raho, agle stream me milte hain! 🔥`,
      `@${cleanAuthor} Aree shukriya bro! 🙌 Kaisa laga gameplay? Channel subscribe karke notification on rakhna! 🎮`,
      `@${cleanAuthor} Love you bhai! ❤️ Roz live aate hain, custom room me zaroor aana! 💥`,
      `@${cleanAuthor} Thank you so much yaar! 🚀 Aise hi support banaye rakho, next video aur OP hogi! 🎯`,
      `@${cleanAuthor} Bhai dil se shukriya! ❤️ Guild: MOHIT ARMY me entry ke liye stream pe active rehna! 👑`
    ];

    const idx = Math.floor(Math.random() * fallbacks.length);
    return fallbacks[idx];
  }
}

module.exports = new AutoCommentResponderService();
