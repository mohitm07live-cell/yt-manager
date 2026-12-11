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
  dailyLimit: 80,                 // Max auto-replies in 24 hours (80 * 50 = 4000 quota units)
  freeFireTrained: true,          // Use Free Fire specialized persona & knowledge
  streamerName: 'MOHIT-M07',
  streamerHandle: '@mohitm07live',
  guildName: 'HELLFIRE™',
  defaultLanguage: 'Hinglish',
  autoHeart: false,
  skipOwnComments: true,
  keywords: {
    uid: "Bhai Mohit ki Free Fire UID: 309464498 (IGN: MOHIT M07Live, Guild: HELLFIRE™ | ID: 3056752921) hai! Request bhej dena bhai! 🎮🔥",
    sensi: "🎯 Headshot Sensitivity: General 98, Red Dot 95, 2X 90, 4X 85, Sniper 70, DPI 440! Try karke feedback dena bhai! ⚡",
    custom: "🔥 Custom Room & 100 Rs Giveaway sham 6 se 8 PM IST live stream par hota hai (kabhi dopahar me bhi)! Bell icon on rakhna bhai! 🏆",
    giveaway: "🎁 50K Subscribers par 8 Years Old Level 72 Free Fire Account (UID: 309464498) Giveaway + weekly redeem codes aate hain bhai! Channel pe active rehna! 💎🔥",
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
    const todayDate = this.getTodayDate();
    const persistedTodayCount = this.replyLogs.filter(log => {
      if (!log?.repliedAt) return false;
      const d = new Date(log.repliedAt).toLocaleDateString('en-IN', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
      return d === todayDate;
    }).length;

    this.stats = {
      totalReplied: this.repliedCommentIds.size,
      lastRunAt: null,
      lastError: null,
      todayCount: persistedTodayCount,
      todayDate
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
    const prevInterval = this.config.checkIntervalMinutes;
    const updated = this.saveConfig(updates);
    if (this.config.enabled) {
      if (!this.intervalTimer || prevInterval !== this.config.checkIntervalMinutes) {
        this.start();
      }
    } else if (this.intervalTimer) {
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
  async processChannelComments(options = {}) {
    const { force = false, maxReplies = null } = options;
    const cycleReplyLimit = maxReplies !== null ? maxReplies : (this.config.maxRepliesPerCycle || 5);
    if (!force && !this.config.enabled) {
      return { success: false, skipped: true, reason: 'Auto-Responder is paused' };
    }
    if (this.isProcessing) {
      return { success: false, skipped: true, reason: 'Scan already in progress' };
    }

    if (!auth.isAuthenticated()) {
      this.stats.lastError = 'Not authenticated with YouTube.';
      return { success: false, skipped: true, reason: this.stats.lastError };
    }
    const authClient = auth.getOAuthClient();

    const quotaInfo = db.getQuotaInfo();
    if (quotaInfo.isExceeded) {
      this.stats.lastError = 'YouTube API daily quota exceeded.';
      return { success: false, skipped: true, reason: this.stats.lastError };
    }

    const today = this.getTodayDate();
    if (this.stats.todayDate !== today) {
      this.stats.todayDate = today;
      this.stats.todayCount = 0;
    }

    if (this.stats.todayCount >= (this.config.dailyLimit || 40)) {
      console.log(`[CommentResponder] Daily limit of ${this.config.dailyLimit} reached. Skipping cycle.`);
      return { success: false, skipped: true, reason: `Daily limit of ${this.config.dailyLimit} reached` };
    }

    this.isProcessing = true;
    this.stats.lastRunAt = new Date().toISOString();
    this.stats.lastError = null;

    let scannedCount = 0;
    let repliedThisCycle = 0;
    let historyDirty = false;

    try {
      const channelInfo = db.getChannelInfo() || {};
      const channelId = channelInfo.id;
      if (!channelId) {
        this.stats.lastError = 'Channel ID not found. Please reconnect YouTube account.';
        return { success: false, skipped: true, reason: this.stats.lastError };
      }

      const threads = await youtubeService.fetchCommentThreads(authClient, {
        channelId: channelId,
        maxResults: 50,
        order: 'time'
      });
      scannedCount = threads.length;

      const myChannelTitle = (channelInfo.title || 'MOHIT-M07').toLowerCase();
      const myCustomUrl = (channelInfo.customUrl || '').replace(/^@+/, '').toLowerCase();

      for (const thread of threads) {
        if (repliedThisCycle >= cycleReplyLimit) break;
        if (this.stats.todayCount >= (this.config.dailyLimit || 40)) break;

        const topComment = thread.snippet?.topLevelComment;
        if (!topComment) continue;

        const commentId = topComment.id;
        if (this.repliedCommentIds.has(commentId)) continue;

        if (thread.snippet?.canReply === false) {
          this.repliedCommentIds.add(commentId);
          historyDirty = true;
          continue;
        }

        const snippet = topComment.snippet || {};
        const authorName = snippet.authorDisplayName || 'Viewer';
        const cleanAuthorForLog = String(authorName).replace(/^@+/, '').trim() || 'Viewer';
        const authorChannelId = snippet.authorChannelId?.value || '';
        const rawCommentText = snippet.textOriginal || snippet.textDisplay || '';
        const commentText = rawCommentText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

        if (!commentText) {
          this.repliedCommentIds.add(commentId);
          historyDirty = true;
          continue;
        }

        // 1. Skip if it's streamer's own comment
        if (authorChannelId === channelId) {
          this.repliedCommentIds.add(commentId);
          historyDirty = true;
          continue;
        }

        const lowerAuthor = authorName.toLowerCase();
        if (lowerAuthor.includes(myChannelTitle) || (myCustomUrl && lowerAuthor.includes(myCustomUrl))) {
          this.repliedCommentIds.add(commentId);
          historyDirty = true;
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
          historyDirty = true;
          continue;
        }

        // 3. Check subscriber & first-comment context
        const subscriberContext = this.getSubscriberContext(authorChannelId, authorName, channelInfo);

        // 4. Generate Free Fire / Humanized Gaming Reply
        const replyText = await this.generateSmartCommentReply(authorName, commentText, subscriberContext);
        if (!replyText) {
          continue;
        }

        // 5. Post Reply via comments.insert
        try {
          await youtubeService.replyToComment(authClient, commentId, replyText);
          
          this.repliedCommentIds.add(commentId);
          historyDirty = true;
          this.saveHistory();

          const logItem = {
            id: commentId,
            author: authorName,
            authorChannelId,
            isFirstSubscriberComment: Boolean(subscriberContext?.isSubscriber && subscriberContext?.isFirstComment),
            subscriberNumber: subscriberContext?.subscriberNumber || null,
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
            message: `🤖 Auto-Replied to comment by @${cleanAuthorForLog}: "${replyText}"`
          });

          this.emit('commentReplied', logItem);

          // Wait 3 seconds between replies to stay natural & safe
          await new Promise(r => setTimeout(r, 3000));
        } catch (postErr) {
          console.error(`[CommentResponder] Failed to post reply to comment ${commentId}:`, postErr.message);
          this.stats.lastError = postErr.message;

          const errMsgLower = String(postErr.message || '').toLowerCase();
          const isFatalCycleErr =
            postErr.code === 401 ||
            errMsgLower.includes('quota') ||
            errMsgLower.includes('unauthorized') ||
            errMsgLower.includes('invalid_grant');

          if (isFatalCycleErr) {
            break; // Stop cycle if quota hit or auth error
          }

          // Per-comment permanent failures (deleted, comments disabled, etc.) shouldn't block other comments
          if (postErr.code === 404 || errMsgLower.includes('disabled') || errMsgLower.includes('notfound')) {
            this.repliedCommentIds.add(commentId);
            historyDirty = true;
          }
        }
      }

      if (historyDirty) {
        this.saveHistory();
      }

      return {
        success: true,
        skipped: false,
        scanned: scannedCount,
        replied: repliedThisCycle,
        error: this.stats.lastError
      };

    } catch (cycleErr) {
      console.error('[CommentResponder] Error in comment processing cycle:', cycleErr.message);
      this.stats.lastError = cycleErr.message;
      return {
        success: false,
        skipped: false,
        scanned: scannedCount,
        replied: repliedThisCycle,
        error: cycleErr.message
      };
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Checks if the commenter is a tracked active subscriber making their first comment.
   */
  getSubscriberContext(authorChannelId, authorName, channelInfo = {}) {
    if (!authorChannelId) return null;

    const subs = db.getSubscribers();
    const activeSubs = subs.filter(s => s.status === 'active');
    const idx = activeSubs.findIndex(s => s.channelId === authorChannelId);
    if (idx === -1) return null;

    const alreadyCommented = this.replyLogs.some(
      log => (log.authorChannelId && log.authorChannelId === authorChannelId) ||
             (log.author && authorName && log.author.toLowerCase() === authorName.toLowerCase())
    );
    if (alreadyCommented) {
      return { isSubscriber: true, isFirstComment: false, subscriberNumber: null };
    }

    const totalSubs = parseInt(channelInfo.subscriberCount, 10);
    // activeSubs is newest-first (unshift in db.syncSubscribers)
    const subscriberNumber = (!Number.isNaN(totalSubs) && totalSubs >= activeSubs.length)
      ? Math.max(1, totalSubs - idx)
      : Math.max(1, activeSubs.length - idx);

    return {
      isSubscriber: true,
      isFirstComment: true,
      subscriberNumber,
      subscribedAt: activeSubs[idx].subscribedAt
    };
  }

  /**
   * Generates a fully trained, humanized Free Fire gamer reply
   */
  async generateSmartCommentReply(authorName, commentText, subscriberContext = null) {
    const cleanAuthor = String(authorName || 'bhai').replace(/^@+/, '').trim();
    const textLower = commentText.toLowerCase().trim();
    const isNewSubFirstComment = Boolean(subscriberContext?.isSubscriber && subscriberContext?.isFirstComment && subscriberContext?.subscriberNumber);
    const subNum = subscriberContext?.subscriberNumber;

    // Direct Free Fire keyword handlers for high accuracy
    const kw = this.config.keywords || {};
    const hasViewerUid = /\b\d{7,12}\b/.test(commentText) || /\b(request\s*bhej|add\s*kar|friend\s*request)\b/i.test(textLower);
    let keywordReply = null;
    if (hasViewerUid) {
      keywordReply = "UID note kar li bhai! 🔥 Sham 6-8 PM wale live custom room me aa jana, wahi add karta hoon! 🎮🙌";
    } else if (/\b(uid|ff\s*id|game\s*id|player\s*id|id\s*bhejo|apni\s*id)\b/i.test(textLower)) {
      keywordReply = kw.uid || DEFAULT_CONFIG.keywords.uid;
    } else if (/\b(sensi|sensitivity|setting|dpi|hud|fire\s*button)\b/i.test(textLower)) {
      keywordReply = kw.sensi || DEFAULT_CONFIG.keywords.sensi;
    } else if (/\b(custom|room|pass|password|1v1|room\s*bana)\b/i.test(textLower)) {
      keywordReply = "🔥 Custom Room & 100 Rs Giveaway sham 6 se 8 PM IST live stream par hota hai (kabhi dopahar me bhi)! Bell icon on rakhna bhai! 🏆";
    } else if (/\b(giveaway|redeem|airdrop|topup|diamond|diamonds)\b/i.test(textLower)) {
      keywordReply = kw.giveaway || DEFAULT_CONFIG.keywords.giveaway;
    } else if (/\b(specs|pc|processor|gpu|rtx|ram)\b/i.test(textLower)) {
      keywordReply = kw.specs || DEFAULT_CONFIG.keywords.specs;
    } else if (/^(ok+|okay|hmm+|haan|acha)$/i.test(textLower)) {
      keywordReply = "Done bhai! 👍🔥 Sham ko live me milte hain!";
    }

    if (keywordReply) {
      if (isNewSubFirstComment) {
        return `@${cleanAuthor} Subscribe karne ke liye dil se shukriya bhai (tum hamare #${subNum} subscriber ho)! ❤️ ${keywordReply}`.slice(0, 260);
      }
      return `@${cleanAuthor} ${keywordReply}`;
    }

    // Try Gemini / Groq AI for 100% humanized, context-aware reply
    if (geminiService.getApiKey() || geminiService.getGroqApiKey()) {
      try {
        const streamer = this.config.streamerName || 'MOHIT-M07';
        const handle = this.config.streamerHandle || '@mohitm07live';
        const systemPrompt = `You are Mohit (${streamer}, ${handle}), an Indian Free Fire YouTube creator ("Your Free Fire Partner") personally replying to comments on your own videos and Shorts.
Channel facts:
- Main game: Garena Free Fire (story/maincharacter Shorts, 4K VFX attitude edits, 1v2 custom challenges, viral tricks, sensitivity/headshot guides, new events).
- Live stream timings: Usually 6:00 PM to 8:00 PM IST in the evening (and sometimes afternoon/daytime) with Live Custom Rooms, 100 Rs Giveaways, and Redeem Codes.
- Free Fire MAX Profile: IGN "MOHIT M07Live", UID: 309464498, Lv. 72 (8 Years Old ID, 58K+ Likes, CS S39 58★ Rusher), Location: Haryana, India.
- Guild: HELLFIRE™ (Guild ID: 3056752921, Lv. 2) | Discord: discord.gg/mkHSm7mrdT | 50K Sub Milestone: 8-year-old Level 72 FF account giveaway.
Write 100% like Mohit himself talking casually to his viewer/brother in natural Indian Hinglish (or Hindi if they wrote in Hindi).
Never sound robotic, formal, or like customer support. Make the commenter feel personally noticed by Mohit so they stay active on the channel and live streams.`;

        const subInstruction = isNewSubFirstComment
          ? `\nIMPORTANT: This viewer JUST subscribed and this is their FIRST comment! Naturally thank them for subscribing, mention that they are subscriber #${subNum} of your channel, reply to what they wrote, and invite them to stay active on streams/chat.`
          : '';

        const prompt = `Viewer "${cleanAuthor}" commented: "${commentText}"${subInstruction}

Write 1 short, natural, human reply (${isNewSubFirstComment ? '12 to 28 words, max 210 chars' : '6 to 22 words, max 150 chars'}).
Rules:
1. Do NOT include "@${cleanAuthor}" at the start (the system adds it automatically).
2. React directly to what they actually wrote:
   - Emoji-only (e.g. "❤️❤️❤️", "😂😂😂") -> warm, matching vibe.
   - Place/country/city (e.g. "Nepal", "MP Ramnagar") -> give a genuine shoutout to their place.
   - Just a name or short word (e.g. "ANUJ", "Vision dev", "Please ❤️") -> friendly personal acknowledgment.
   - Gameplay/video praise or question -> reply specifically to their point like a real gamer.
3. Output ONLY the reply text, no quotes, no hashtags.`;

        const aiResponse = await geminiService.generateText(prompt, systemPrompt, {
          temperature: 0.8,
          maxOutputTokens: 500
        });

        if (aiResponse) {
          let body = aiResponse
            .replace(/^["'\s]+|["'\s]+$/g, '')
            .replace(new RegExp(`^@${cleanAuthor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[,:\\s]*`, 'i'), '')
            .replace(/^@[A-Za-z0-9_.-]+[,:\s]+/, '')
            .trim();

          // Guard against truncated or empty AI output (e.g. "@K", "@Md", or 1-word cutoffs)
          const hasMeaningfulBody = body.length >= 8 && !/^@/.test(body);
          if (hasMeaningfulBody) {
            return `@${cleanAuthor} ${body}`.slice(0, 240);
          }
          console.warn(`[CommentResponder] Discarded invalid/truncated AI reply ("${aiResponse}") for "${commentText}"`);
        }
      } catch (geminiErr) {
        console.warn('[CommentResponder] Gemini generation error, using fallback template:', geminiErr.message);
      }
    }

    // Context-aware Natural Gamer Fallback Templates
    if (isNewSubFirstComment) {
      const subFallbacks = [
        `@${cleanAuthor} Aree welcome to the family bhai! ❤️ Tum hamare #${subNum} subscriber ho — subscribe karne ke liye dil se shukriya! Live stream pe milte hain! 🔥`,
        `@${cleanAuthor} Dil se shukriya subscribe karne ke liye bhai! 🙌 Tum hamare #${subNum} subscriber ho! Channel pe active rehna, agle stream me zaroor aana! 🎮❤️`
      ];
      return subFallbacks[Math.floor(Math.random() * subFallbacks.length)];
    }

    const isEmojiOnly = /^[\p{Emoji}\s]+$/u.test(commentText.trim()) && commentText.trim().length > 0;
    const fallbacks = isEmojiOnly
      ? [
          `@${cleanAuthor} Dil se love you bhai! ❤️🔥`,
          `@${cleanAuthor} Aree full vibe hai bhai! 🙌🔥`,
          `@${cleanAuthor} Shukriya bhai itne pyaar ke liye! ❤️✨`
        ]
      : [
          `@${cleanAuthor} Shukriya bhai support ke liye! ❤️🔥`,
          `@${cleanAuthor} Aree love you bhai, agle live pe milte hain chat me! 🙌🎮`,
          `@${cleanAuthor} Kya haal bhai! Full support banaye rakhna ❤️🚀`,
          `@${cleanAuthor} Dil se thank you yaar, aise hi active rehna channel pe! 🔥✨`
        ];

    const idx = Math.floor(Math.random() * fallbacks.length);
    return fallbacks[idx];
  }
}

module.exports = new AutoCommentResponderService();
