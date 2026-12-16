// @ts-check
import fs from "fs";
import { Router } from "express";
import multer from "multer";
import { verifyToken } from "../middleware/auth.js";
import { requireRole } from "../middleware/requireRole.js";
import { userRateLimit } from "../middleware/userRateLimit.js";
import { validateIntParam } from "../middleware/validateIntParam.js";
import * as controllersMedia from "../controllers/controllersMedia.js";
import * as controllersMediaFiles from "../controllers/controllersMediaFiles.js";
import * as controllersMediaTags from "../controllers/controllersMediaTags.js";
import { LOCAL_UPLOAD_DIR } from "../lib/storage.js";
import { MEDIA_TYPE_BY_EXT, extensionOf } from "../lib/mediaFormats.js";
import { logger } from "../lib/logger.js";
import { env } from "../lib/env.js";

const router = Router();

// Default matches the previous hard-coded value so nothing that uploads today
// starts failing. Now that the destination is disk rather than the heap, the
// real constraint is free space — lower this once you know what the box has.
const MAX_UPLOAD_BYTES = env.maxUploadBytes;

// The stored filename is generated, never taken from the client, so an
// originalname of "../../etc/passwd" cannot escape the directory.
const generatedFilename = (originalname) => {
  const ext = extensionOf(originalname);
  return `${Date.now()}-${Math.random().toString(36).slice(2)}${ext ? `.${ext}` : ""}`;
};

// diskStorage, not memoryStorage: the previous config buffered the entire body
// in the Node heap, so two concurrent 1GB uploads could exhaust it. Writing
// straight into LOCAL_UPLOAD_DIR (rather than a temp dir) also sidesteps EXDEV
// — on Windows the temp dir is often on a different volume and fs.rename across
// volumes fails.
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      fs.promises
        .mkdir(LOCAL_UPLOAD_DIR, { recursive: true })
        .then(() => cb(null, LOCAL_UPLOAD_DIR))
        .catch(cb);
    },
    filename: (req, file, cb) => cb(null, generatedFilename(file.originalname)),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  // Filter on the EXTENSION, not the client-declared mimetype: the extension is
  // what getMimeType uses to pick the Content-Type on the way back out, so it is
  // the field that actually has to be trustworthy. The mediaType cross-check
  // happens in the controller, where the parsed body is available — here the
  // file part can arrive before the text fields.
  fileFilter: (req, file, cb) => {
    const ext = extensionOf(file.originalname);
    if (!MEDIA_TYPE_BY_EXT[ext]) {
      return cb(new Error("Only video, audio, and text files are allowed"));
    }
    cb(null, true);
  },
});

router.use(verifyToken);

// Only lecturers/admins manage the library. The controller still enforces
// is_published visibility on reads (students never see unpublished items).
const canManage = requireRole("lecturer", "admin");

// Asking the model for tag proposals (PRD ARCH-4) spends money on every press;
// a handful a minute is more than a person tagging lessons by hand needs.
const aiTagLimiter = userRateLimit({
  windowMs: 60 * 1000,
  max: 6,
  message: "Too many tag suggestion requests, please wait a minute",
});

router.get("/get-all", controllersMedia.getAllMedia);

// Before "/:id" — validateIntParam would reject the literal "tags" as a
// malformed id and this route would be unreachable. Same hazard as "/my" in
// routersCourses and "/pending" in routersUsers.
router.get("/tags", controllersMediaTags.getTags);
router.get("/creators", controllersMedia.getCreators);
// The oldest lesson's day, where the archive's date filter starts. Before "/:id".
router.get("/date-range", controllersMedia.getDateRange);
// One lecturer's page (PRD ATTR-10). Two segments, so "/:id" cannot take it.
router.get("/creators/:name", controllersMedia.getCreatorProfile);
// Before "/:id" — validateIntParam would otherwise reject the literal
// "continue-watching" as a malformed id and this route would be unreachable.
router.get("/continue-watching", controllersMedia.getContinueWatching);
// Before "/:id" for the same reason.
router.get("/history", controllersMedia.getHistory);
router.get("/:id", validateIntParam("id"), controllersMedia.getMediaById);
// A lesson recorded in a live session: that session's chat (PRD REC-3).
router.get("/:id/session-chat", validateIntParam("id"), controllersMedia.getSessionChat);
// multer reports a rejected file (wrong type, over the size limit) through its
// own callback rather than as an AppError, so it needs this wrapper to become a
// 400 instead of falling through to the generic 500 handler.
router.post("/upload", canManage, (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      logger.warn(`[upload] rejected: ${err.message}`);
      return res.status(400).json({ message: err.message });
    }
    next();
  });
}, controllersMedia.createMedia);
router.put("/update/:id", canManage, validateIntParam("id"), controllersMedia.updateMedia);

// What to tag it with. A read, but a privileged one: it is offered to the person
// who may set the tags, and the controller checks that this item is theirs.
router.get(
  "/:id/tag-suggestions",
  canManage,
  validateIntParam("id"),
  controllersMediaTags.getTagSuggestions
);
// A tag that does not exist yet, proposed from this item's tagging dialog. It
// waits for an admin (routersAdmin) and is attached to the item on approval.
router.get("/:id/tag-proposals", canManage, validateIntParam("id"), controllersMediaTags.getMediaTagProposals);
// Tags the LLM proposed (PRD ARCH-4). Asking spends, so it is limited per user.
router.get("/:id/ai-tag-suggestions", canManage, validateIntParam("id"), controllersMediaTags.getAiTagSuggestions);
router.post("/:id/ai-tag-suggestions", canManage, aiTagLimiter, validateIntParam("id"), controllersMediaTags.requestAiTagSuggestions);
router.post("/:id/ai-tag-suggestions/approve", canManage, validateIntParam("id"), controllersMediaTags.approveAiTagSuggestions);
router.delete("/:id/ai-tag-suggestions", canManage, validateIntParam("id"), controllersMediaTags.dismissAiTagSuggestions);
router.post("/:id/tag-proposals", canManage, validateIntParam("id"), controllersMediaTags.proposeTagForMedia);
router.delete(
  "/:id/tag-proposals/:proposalId",
  canManage,
  validateIntParam("id"),
  validateIntParam("proposalId"),
  controllersMediaTags.withdrawMediaTagProposal
);
router.delete("/delete/:id", canManage, validateIntParam("id"), controllersMedia.deleteMedia);
router.get("/:id/stream", validateIntParam("id"), controllersMediaFiles.streamMedia);
router.get("/:id/download", validateIntParam("id"), controllersMediaFiles.downloadMedia);
// Each request here is a full ffmpeg transcode of a lecture on the API host, so
// it is limited per user here and capped globally in the controller
// (MAX_CONCURRENT_AUDIO_EXTRACTS). Nobody downloads ten lectures a minute.
const audioExtractLimiter = userRateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: "Too many audio downloads, please try again in a minute",
});
router.get("/:id/download/audio", audioExtractLimiter, validateIntParam("id"), controllersMediaFiles.downloadMediaAudio);
router.get("/:id/progress", validateIntParam("id"), controllersMedia.getProgress);
router.post("/:id/progress", validateIntParam("id"), controllersMedia.saveProgress);
// The lesson page was opened (migration 055) — for the history.
router.post("/:id/view", validateIntParam("id"), controllersMedia.recordView);

export default router;
