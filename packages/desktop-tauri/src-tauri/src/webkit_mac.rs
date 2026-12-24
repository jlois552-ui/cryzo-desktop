//! Runs the browser pane's page script on macOS through WKWebView's `callAsyncJavaScript`, which
//! awaits the script's promise and hands back its value.

use std::{cell::Cell, ffi::c_void};

use block2::RcBlock;
use objc2::{MainThreadMarker, runtime::AnyObject};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_foundation::{NSDataBase64EncodingOptions, NSDictionary, NSError, NSString};
use objc2_web_kit::{WKContentWorld, WKWebView};

/// Calls `body` as the body of an async function in the page and passes its string result, or the
/// error it threw, to `finish`. Must run on the main thread, which `with_webview` provides.
pub fn call(
    webview: *mut c_void,
    body: &str,
    finish: Box<dyn FnOnce(Result<String, String>) + Send>,
) {
    let Some(main) = MainThreadMarker::new() else {
        finish(Err(
            "the browser pane must be called on the main thread".into()
        ));
        return;
    };
    // SAFETY: Tauri's `PlatformWebview::inner` is the pane's live WKWebView, borrowed for this call.
    let Some(webview) = (unsafe { webview.cast::<WKWebView>().as_ref() }) else {
        finish(Err("the browser pane isn't open".into()));
        return;
    };
    let finish = Cell::new(Some(finish));
    let handler = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
        let Some(finish) = finish.take() else {
            return;
        };
        // SAFETY: WebKit passes a live NSError or null.
        if let Some(error) = unsafe { error.as_ref() } {
            // WebKit's description only says "A JavaScript exception occurred"; the exception's own
            // message, which says what failed, is in the error's details.
            let message = error
                .userInfo()
                .objectForKey(&NSString::from_str("WKJavaScriptExceptionMessage"))
                .and_then(|value| value.downcast::<NSString>().ok())
                .map(|message| message.to_string());
            let description = error.localizedDescription().to_string();
            finish(Err(match message {
                Some(message) => format!("{description}: {message}"),
                None => description,
            }));
            return;
        }
        // SAFETY: a live object or null; the script returns a JSON string.
        let text = unsafe { result.as_ref() }
            .and_then(|object| object.downcast_ref::<NSString>())
            .map(NSString::to_string);
        finish(text.ok_or_else(|| "the page returned nothing".to_string()));
    });
    // SAFETY: main-thread WebKit calls on a live web view; the block outlives the call because
    // WebKit copies it.
    unsafe {
        webview.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
            &NSString::from_str(body),
            None,
            None,
            &WKContentWorld::pageWorld(main),
            Some(&handler),
        );
    }
}

/// Whether the page is still on its way. Must run on the main thread.
pub fn loading(webview: *mut c_void) -> bool {
    // SAFETY: Tauri's `PlatformWebview::inner` is the pane's live WKWebView, borrowed for this call.
    unsafe { webview.cast::<WKWebView>().as_ref() }
        .is_some_and(|webview| unsafe { webview.isLoading() })
}

/// Takes a picture of the page as it shows and passes `{"data": <base64>}` to `finish`, as the
/// DevTools Protocol's `Page.captureScreenshot` answers. Must run on the main thread.
pub fn snapshot(
    webview: *mut c_void,
    jpeg: bool,
    finish: Box<dyn FnOnce(Result<String, String>) + Send>,
) {
    // SAFETY: Tauri's `PlatformWebview::inner` is the pane's live WKWebView, borrowed for this call.
    let Some(webview) = (unsafe { webview.cast::<WKWebView>().as_ref() }) else {
        finish(Err("the browser pane isn't open".into()));
        return;
    };
    let finish = Cell::new(Some(finish));
    let handler = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        let Some(finish) = finish.take() else {
            return;
        };
        // SAFETY: WebKit passes a live image or null, and a live error or null.
        let (image, error) = unsafe { (image.as_ref(), error.as_ref()) };
        let kind = if jpeg {
            NSBitmapImageFileType::JPEG
        } else {
            NSBitmapImageFileType::PNG
        };
        let data = image
            .and_then(|image| image.TIFFRepresentation())
            .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
            // SAFETY: an empty dictionary holds no value of a wrong type.
            .and_then(|bitmap| unsafe {
                bitmap.representationUsingType_properties(kind, &NSDictionary::new())
            })
            .map(|data| {
                data.base64EncodedStringWithOptions(NSDataBase64EncodingOptions(0))
                    .to_string()
            });
        finish(match data {
            Some(data) => Ok(format!(r#"{{"data":"{data}"}}"#)),
            None => Err(error.map_or("the page has no picture yet".into(), |error| {
                error.localizedDescription().to_string()
            })),
        });
    });
    // SAFETY: a main-thread WebKit call on a live web view, which copies the block.
    unsafe { webview.takeSnapshotWithConfiguration_completionHandler(None, &handler) };
}
