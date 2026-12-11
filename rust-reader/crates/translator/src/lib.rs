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
pub mod hanzi_skip;
pub mod models;
pub mod preprocess;
pub mod provider;
pub mod scheduler;
pub mod visual;

pub use cache::TRANSLATIONS_DB_FILENAME;
pub use glossary::{
    PromptBundle, SlicePromptHint, build_compact_retranslate_prompts, build_explain_bubble_prompts,
    build_region_translation_prompts, build_translation_prompts,
    build_translation_prompts_with_context, build_work_recap_prompts, compute_context_hash,
    compute_context_hash_with_options, compute_context_hash_with_style_and_options,
    compute_glossary_hash, merge_suggested_characters, merge_suggested_glossary,
    style_preset_guidance,
};
pub use hanzi_skip::apply_hanzi_equivalence_skip;
pub use models::{
    BubbleExplainRequest, BubbleExplanation, BubblePatch, BubbleTranslation, CharacterProfile,
    CompactBubbleRequest, DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_MODEL, DEFAULT_OPENAI_BASE_URL,
    DEFAULT_OPENAI_MODEL, DEFAULT_SOURCE_LANG, DEFAULT_STYLE_PRESET, DEFAULT_STYLE_PROMPT,
    DEFAULT_TARGET_LANG, DialogueTurn, GlossaryEntry, PageTranslationResult, ProviderKind,
    RecapCharacterEntry, RegionTranslationResult, TranslationStats, TranslatorConfig,
    WorkRecapRequest, WorkRecapResult, compute_page_hash, extract_recent_dialogues, mask_secret,
    normalize_style_preset, parse_style_preset, validate_region_box,
};
pub use preprocess::{
    DEFAULT_STRIP_OVERLAP, DEFAULT_STRIP_WINDOW_HEIGHT, ImageSlice, JPEG_QUALITY,
    OVERLAP_IOU_THRESHOLD, PreparedPage, PreparedRegion, SAME_SLICE_DUPLICATE_IOU_THRESHOLD,
    SlicedBubble, box_iou, compute_smart_strip_windows, deduplicate_single_page_bubbles,
    deduplicate_slice_bubbles, make_sliced_bubble, map_region_box_to_full, map_slice_box_to_full,
    prepare_page_images, prepare_region_image,
};
pub use provider::{
    CompactInferenceOutput, ExplainInferenceOutput, GeminiNativeProvider,
    OpenAiCompatibleProvider, ProviderInferenceOutput, RecapInferenceOutput, TranslationProvider,
    gemini_generate_content_url, openai_chat_completions_url, parse_compact_retranslate_output,
    parse_explain_bubble_output, parse_model_translation_output, parse_work_recap_output,
};
pub use scheduler::{CompactError, PrefetchEvent, PrefetchPageItem, TranslatorService};
pub use visual::refine_bubbles_visually;
