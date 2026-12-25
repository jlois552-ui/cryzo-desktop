//! Reads this process's own window, web page included, the way Cryzo is read when an agent looks at
//! Cryzo. On macOS that question is answered inside the process, and the web view ends the app when
//! it's asked away from the main thread. It has its own `main` because AppKit needs the real main
//! thread, which the test harness keeps.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    use cryzo_desktop_control::{DesktopThread, Output, Settings};
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
    use serde_json::json;
    use std::time::Duration;

    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {}
    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

    // SAFETY: a plain question to ApplicationServices.
    if !unsafe { accessibility_sys::AXIsProcessTrusted() } {
        println!("skipped: this program has no Accessibility permission");
        return;
    }
    // SAFETY: AppKit and WebKit calls on the main thread, with the arguments their headers name.
    let app: Retained<AnyObject> = unsafe { msg_send![class!(NSApplication), sharedApplication] };
    unsafe {
        let _: bool = msg_send![&*app, setActivationPolicy: 1isize];
        // Small, in the corner and behind the other windows.
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(240.0, 160.0));
        let window: Retained<AnyObject> = msg_send![
            msg_send![class!(NSWindow), alloc],
            initWithContentRect: frame,
            styleMask: 1usize,
            backing: 2usize,
            defer: false
        ];
        let _: () = msg_send![&*window, setTitle: &*NSString::from_str("Cryzo own window test")];
        let web: Retained<AnyObject> =
            msg_send![msg_send![class!(WKWebView), alloc], initWithFrame: frame];
        let page = NSString::from_str("<h1>Our own page</h1><button>Share it</button>");
        let _: Option<Retained<AnyObject>> =
            msg_send![&*web, loadHTMLString: &*page, baseURL: None::<&AnyObject>];
        let _: () = msg_send![&*window, setContentView: &*web];
        let _: () = msg_send![&*window, orderBack: None::<&AnyObject>];
        // The window lives until the process ends.
        std::mem::forget((window, web));
    }
    std::thread::spawn(|| {
        let desktop = DesktopThread::start(Settings::default()).expect("desktop control starts");
        let mut seen = String::new();
        // The page's own text arrives a moment after its window does.
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(500));
            seen = match desktop.call("snapshot", json!({"window":"Cryzo own window test"})) {
                Ok(Output::Text(text)) => text,
                Ok(Output::Image { .. }) => unreachable!("a snapshot is text"),
                Err(error) => format!("{error:#}"),
            };
            if seen.contains("Share it") {
                println!("ok: read our own window");
                std::process::exit(0);
            }
        }
        eprintln!("never read the page in our own window: {seen}");
        std::process::exit(1);
    });
    let _: () = unsafe { msg_send![&*app, run] };
}
