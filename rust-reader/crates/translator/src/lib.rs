//! Multimodal VLM manga translation engine for Yejian v6.
//!
//! Supports Gemini Native API and OpenAI-compatible vision endpoints with:
//! - High-resolution preprocessing & automatic overlapping strip tiling for long webtoons
//! - Exact normalized coordinate inverse-mapping & overlap-band deduplication
//! - Work-scoped glossary & rolling 2-page cross-page context memory
//! - SQLite WAL persistence (`translations.sqlite3`), manual bubble edit protection, and token stats
//! - Generation-guarded background prefetch scheduler with foreground preemption

pub mod cache;
pub mod glossary;
pub mod models;
pub mod preprocess;
pub mod provider;
pub mod scheduler;

pub use cache::TRANSLATIONS_DB_FILENAME;
pub use glossary::{PromptBundle, SlicePromptHint, compute_glossary_hash};
pub use models::{
    BubbleTranslation, DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_MODEL, DEFAULT_OPENAI_BASE_URL,
    DEFAULT_OPENAI_MODEL, DEFAULT_SOURCE_LANG, DEFAULT_STYLE_PROMPT, DEFAULT_TARGET_LANG,
    GlossaryEntry, PageTranslationResult, ProviderKind, TranslationStats, TranslatorConfig,
    compute_page_hash, mask_secret,
};
pub use preprocess::{
    DEFAULT_STRIP_OVERLAP, DEFAULT_STRIP_WINDOW_HEIGHT, ImageSlice, JPEG_QUALITY,
    OVERLAP_IOU_THRESHOLD, PreparedPage, SAME_SLICE_DUPLICATE_IOU_THRESHOLD, SlicedBubble,
    box_iou, deduplicate_single_page_bubbles, deduplicate_slice_bubbles, make_sliced_bubble,
    map_slice_box_to_full, prepare_page_images,
};
pub use provider::{
    GeminiNativeProvider, OpenAiCompatibleProvider, ProviderInferenceOutput, TranslationProvider,
    gemini_generate_content_url, openai_chat_completions_url, parse_model_translation_output,
};
pub use scheduler::{PrefetchEvent, PrefetchPageItem, TranslatorService};
