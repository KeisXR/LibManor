//! Force a dark appearance on in-app browser pages.
//!
//! WebView2's `WebContentsForceDark` flag is fixed when the browser environment
//! starts, applies to every WebView that shares it (including the hidden account
//! probe), and needs a restart to toggle. Chromium's algorithmic dark mode also
//! does not promise that photos stay their original colors.
//!
//! The same CSS is used on Windows, macOS, and Linux instead. `html` gets
//! `invert(1)`, so a light background becomes dark and dark text becomes light.
//! `img`, `video`, `canvas`, and the other replaced image-like elements get
//! `invert(1)` again. Invert is its own inverse, so those pixels come back
//! exactly. BOOTH draws item thumbnails, tag banners, and user avatars as an
//! inline `style="background-image:url(...)"` on a `div` or `a`, so an element
//! whose inline style sets a background image gets the same second invert
//! (except `html` and `body`, which would undo the whole page). Anything inside
//! a restored element is already back to its original colors, so a nested
//! image-like element gets no filter instead of a third invert. Backgrounds set
//! from a stylesheet class are not detected; that would need a DOM scan and
//! attributes written onto page elements.
//! `hue-rotate(180deg)` is not used: after a channel clips to 0 or 255
//! it does not undo, and saturated colors (a blue canvas, a red photo) shift.
//! The sheet is attached with `adoptedStyleSheets` so the page DOM stays
//! unchanged; a `style` element is only the fallback.
//!
//! The hidden account probe, the toolbar, and the main window never receive it.
//! Cookies and page storage are not touched.

use std::sync::atomic::{AtomicBool, Ordering};

static ENABLED: AtomicBool = AtomicBool::new(false);

/// Applied to `html`. Light backgrounds become dark and dark text becomes light.
pub const PAGE_FILTER: &str = "invert(1)";
/// Applied again to image-like elements. `invert(1)` twice is the original color.
pub const MEDIA_FILTER: &str = "invert(1)";

/// Elements whose pixels get [`MEDIA_FILTER`] to come back to their original colors.
/// A YouTube embed iframe is restored as a whole: the script does not run inside
/// child frames, so the player only sees the page's invert and this second one.
macro_rules! restored_media {
    () => {
        concat!(
            "img,video,canvas,embed,object,input[type='image'],svg image,",
            ":not(html):not(body)[style*='background-image' i][style*='url(' i],",
            ":not(html):not(body)[style*='background:' i][style*='url(' i],",
            "iframe[src*='youtube.com/embed/' i],",
            "iframe[src*='youtube-nocookie.com/embed/' i]"
        )
    };
}

/// User CSS. Image-like elements repeat [`PAGE_FILTER`], which restores their pixels.
/// The second rule clears the filter on an image-like element inside another one,
/// whose pixels the outer second invert has already restored.
pub const FORCE_DARK_CSS: &str = concat!(
    "html{background-color:#fff!important;filter:invert(1)!important;}",
    restored_media!(),
    "{filter:invert(1)!important;}",
    ":is(",
    restored_media!(),
    ") :is(",
    restored_media!(),
    "){filter:none!important;}"
);

/// Sites with their own dark theme. Inverting them turns that theme light, so the
/// top page on these hosts and their subdomains is left as the site draws it.
pub const OWN_THEME_HOSTS: &[&str] = &["youtube.com", "youtube-nocookie.com"];

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// Page webviews only. The probe is `booth-probe` and toolbars are `booth-toolbar*`.
pub fn is_page_webview(label: &str) -> bool {
    match label.strip_prefix("booth-tab-") {
        Some(rest) => !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()),
        None => false,
    }
}

/// Document-start script. `enabled` is the setting at the moment the string is built.
/// A later load evaluates a freshly built string so a toggle does not need a restart.
/// It only acts in the top frame: the page's `html` invert already covers child
/// frames, and a second one inside them would turn their media back to negative.
/// WebView2 runs document-start scripts before the parser has created `html`
/// (WKWebView runs them after), so the sheet and its marker live on the document,
/// which exists from the start. Only the `style` fallback waits for `html`.
pub fn force_dark_script(enabled: bool) -> String {
    let css = serde_json::to_string(FORCE_DARK_CSS).unwrap_or_else(|_| "\"\"".to_string());
    let hosts = serde_json::to_string(OWN_THEME_HOSTS).unwrap_or_else(|_| "[]".to_string());
    let flag = if enabled { "true" } else { "false" };
    format!(
        r#"(function(){{try{{if(window.top!==window.self)return;}}catch(ignore0){{return;}}var enabled={flag};var OWN_THEME={hosts};var host=String(location.hostname||"").toLowerCase();for(var k=0;k<OWN_THEME.length;k++){{var own=OWN_THEME[k];if(host===own||host.slice(-own.length-1)==="."+own)enabled=false;}}var STYLE_ID="vrclibman-force-dark";var MARK="__vrclibmanForceDarkSheet";var CSS={css};function apply(on){{try{{var doc=document;var root=doc.documentElement;var current=doc[MARK]||null;var fallback=doc.getElementById(STYLE_ID);if(!on){{if(current&&doc.adoptedStyleSheets){{var kept=[];var list=doc.adoptedStyleSheets;for(var i=0;i<list.length;i++)if(list[i]!==current)kept.push(list[i]);doc.adoptedStyleSheets=kept;}}try{{delete doc[MARK];}}catch(ignore){{doc[MARK]=null;}}if(fallback&&fallback.getAttribute("data-vrclibman")==="force-dark"&&fallback.parentNode)fallback.parentNode.removeChild(fallback);return true;}}if(current||(fallback&&fallback.getAttribute("data-vrclibman")==="force-dark"))return true;try{{if(typeof CSSStyleSheet==="function"&&doc.adoptedStyleSheets&&CSSStyleSheet.prototype.replaceSync){{var sheet=new CSSStyleSheet();sheet.replaceSync(CSS);var next=[];var existing=doc.adoptedStyleSheets;for(var j=0;j<existing.length;j++)next.push(existing[j]);next.push(sheet);doc.adoptedStyleSheets=next;doc[MARK]=sheet;return true;}}}}catch(ignore2){{}}if(!root){{if(typeof MutationObserver==="function"){{var watcher=new MutationObserver(function(){{if(doc.documentElement){{watcher.disconnect();apply(on);}}}});watcher.observe(doc,{{childList:true}});}}return false;}}var style=doc.createElement("style");style.id=STYLE_ID;style.setAttribute("data-vrclibman","force-dark");style.textContent=CSS;(doc.head||root).appendChild(style);return true;}}catch(ignore3){{return false;}}}}apply(enabled);}})();"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_darkens_the_page_and_restores_images_with_a_second_invert() {
        assert_eq!(PAGE_FILTER, "invert(1)");
        assert_eq!(MEDIA_FILTER, PAGE_FILTER);
        assert_eq!(
            FORCE_DARK_CSS.matches("filter:invert(1)!important").count(),
            2
        );
        assert!(!FORCE_DARK_CSS.contains("hue-rotate"));
        assert!(FORCE_DARK_CSS.starts_with("html{"));
        assert!(FORCE_DARK_CSS.contains("background-color:#fff"));
        assert!(
            FORCE_DARK_CSS.contains("img,video,canvas,embed,object,input[type='image'],svg image")
        );
        assert!(
            FORCE_DARK_CSS
                .contains(":not(html):not(body)[style*='background-image' i][style*='url(' i]")
        );
        assert!(
            FORCE_DARK_CSS
                .contains(":not(html):not(body)[style*='background:' i][style*='url(' i]")
        );
        assert!(FORCE_DARK_CSS.ends_with("{filter:none!important;}"));
        // Only YouTube embeds among iframes. Other frames stay dark with the page.
        assert!(FORCE_DARK_CSS.contains("iframe[src*='youtube.com/embed/' i]"));
        assert!(FORCE_DARK_CSS.contains("iframe[src*='youtube-nocookie.com/embed/' i]"));
        for (at, _) in FORCE_DARK_CSS.match_indices("iframe") {
            assert!(FORCE_DARK_CSS[at..].starts_with("iframe[src*='youtube"));
        }
        assert!(!FORCE_DARK_CSS.contains("picture"));
        assert!(!FORCE_DARK_CSS.contains("*{"));
    }

    #[test]
    fn script_uses_adopted_stylesheets_and_leaves_storage_alone() {
        let on = force_dark_script(true);
        let off = force_dark_script(false);
        assert!(on.contains("var enabled=true"));
        assert!(off.contains("var enabled=false"));
        assert!(!off.contains("var enabled=true"));
        for script in [&on, &off] {
            assert_eq!(script.matches("filter:invert(1)!important").count(), 2);
            assert!(!script.contains("hue-rotate"));
            assert!(script.contains("adoptedStyleSheets"));
            assert!(script.contains("replaceSync"));
            assert!(script.contains("createElement(\"style\")"));
            assert!(script.contains("vrclibman-force-dark"));
            // Child frames are left alone and YouTube keeps its own theme.
            assert!(script.starts_with("(function(){try{if(window.top!==window.self)return;}"));
            assert!(script.contains(r#"var OWN_THEME=["youtube.com","youtube-nocookie.com"];"#));
            assert!(script.contains("enabled=false"));
            let lower = script.to_ascii_lowercase();
            // The host name youtube-nocookie.com is data; the cookie APIs are not used.
            assert!(!lower.contains("document.cookie"));
            assert!(!lower.contains("cookiestore"));
            assert!(!lower.contains("localstorage"));
            assert!(!lower.contains("sessionstorage"));
            assert!(!lower.contains("indexeddb"));
        }
    }

    /// `test/force-dark-document-start.test.mjs` runs this script in Chromium at document
    /// creation, before `html` exists, the way WebView2 runs it. The copy it reads must be
    /// the script built here. To refresh it after changing the script:
    /// `VRCLIBMAN_WRITE_FORCE_DARK_FIXTURE=1 cargo test --lib browser_dark`.
    #[test]
    fn the_chromium_test_runs_the_current_document_start_script() {
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../test/fixtures/force-dark-document-start.js"
        );
        let script = force_dark_script(true);
        if std::env::var_os("VRCLIBMAN_WRITE_FORCE_DARK_FIXTURE").is_some() {
            std::fs::write(fixture, &script).unwrap();
        }
        let saved = std::fs::read_to_string(fixture).unwrap_or_default();
        assert_eq!(
            saved.trim_end(),
            script,
            "test/fixtures/force-dark-document-start.js is out of date"
        );
    }

    #[test]
    fn only_numbered_page_tabs_are_darkened() {
        assert!(is_page_webview("booth-tab-1"));
        assert!(is_page_webview("booth-tab-20"));
        assert!(!is_page_webview("booth-tab-"));
        assert!(!is_page_webview("booth-tab-1a"));
        assert!(!is_page_webview("booth-probe"));
        assert!(!is_page_webview("booth-toolbar"));
        assert!(!is_page_webview("booth-toolbar-1"));
        assert!(!is_page_webview("booth-win-1"));
        assert!(!is_page_webview("main"));
    }

    #[test]
    fn display_pages_install_the_script_and_the_probe_does_not() {
        let surface = include_str!("browser_surface.rs");
        let mount = function_body(surface, "fn mount_tab");
        assert!(mount.contains("initialization_script_for_all_frames"));
        assert!(mount.contains("browser_dark::force_dark_script"));
        assert!(mount.contains("browser_dark::enabled()"));
        let finished = mount
            .find("読み終わり")
            .expect("page load distinguishes the finished event");
        assert!(mount[finished..].contains("browser_dark::force_dark_script"));
        let sync = function_body(surface, "pub fn sync_force_dark");
        assert!(sync.contains("is_page_webview"));
        assert!(sync.contains(".eval("));
        assert!(!sync.contains("booth-probe"));

        let browser = include_str!("browser.rs");
        let probe = function_body(browser, "fn open_profile_probe");
        assert!(!probe.contains("force_dark"));
        assert!(!probe.contains("browser_dark"));
        assert!(!probe.contains("adoptedStyleSheets"));

        let commands = include_str!("commands.rs");
        assert!(function_body(commands, "pub fn update_settings").contains("sync_force_dark"));
        let startup = include_str!("lib.rs");
        assert!(startup.contains("browser_dark::set_enabled"));
    }

    fn function_body<'a>(source: &'a str, name: &str) -> &'a str {
        let start = source
            .find(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        let rest = &source[start..];
        let after = rest.find('\n').unwrap() + 1;
        let tail = &rest[after..];
        let end = tail
            .find("\nfn ")
            .or_else(|| tail.find("\npub fn "))
            .or_else(|| tail.find("\npub(crate) fn "))
            .or_else(|| tail.find("\nasync fn "))
            .or_else(|| tail.find("\npub async fn "))
            .unwrap_or(tail.len());
        &rest[..after + end]
    }
}
