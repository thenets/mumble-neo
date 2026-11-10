//! The AppKit side of toolbar.rs: an NSToolbar in the window's unified title
//! bar, built from the page's model, and the sidebar material behind the web
//! view. Main thread only (toolbar.rs calls in through run_on_main_thread).
//!
//! Linked against the macOS 26 SDK, the toolbar's items draw as Liquid Glass
//! by themselves; on older systems they are the usual bordered items.
//!
//!   - Items: a menu is an NSMenuToolbarItem (its NSMenu rebuilt in place on
//!     every publish, so it is right whenever it opens), a button an
//!     NSToolbarItem. Hidden items use NSToolbarItem.hidden (macOS 15+);
//!     before that the toolbar is rebuilt with the visible ones.
//!   - Picks: a menu entry carries "item\u{1f}entry" as its representedObject;
//!     choosing it, pressing a button or opening a menu calls `send`.
//!   - The backdrop: an NSVisualEffectView (sidebar material, behind-window
//!     blending, following the window's active state) under the web view,
//!     whose own background is turned off, so what the page leaves
//!     transparent (its sidebars) shows the desktop blurred through.

use std::cell::RefCell;
use std::collections::HashMap;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{available, define_class, msg_send, sel, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSApplication, NSAutoresizingMaskOptions, NSControlStateValueOff, NSControlStateValueOn, NSImage, NSMenu,
    NSMenuDelegate, NSMenuItem, NSMenuToolbarItem, NSToolbar, NSToolbarDelegate, NSToolbarDisplayMode,
    NSToolbarFlexibleSpaceItemIdentifier, NSToolbarItem, NSView, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
    NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowOrderingMode, NSWindowToolbarStyle,
};
use objc2_foundation::{ns_string, NSArray, NSNumber, NSPoint, NSString};

use crate::toolbar::{Action, Entry, EntryKind, Item, ItemKind, Model};

pub type Send = Box<dyn Fn(Action)>;

const SEP: char = '\u{1f}';
/// The leading items, before the flexible space; the rest sit at the trailing end.
const LEADING: &[&str] = &["channels"];

#[derive(Default)]
struct State {
    model: Model,
    items: HashMap<String, Retained<NSToolbarItem>>,
    menus: Vec<(Retained<NSMenu>, String)>,
    /// The identifiers the current toolbar was built with.
    identifiers: Vec<String>,
    toolbar: Option<Retained<NSToolbar>>,
    backdrop: Option<Retained<NSVisualEffectView>>,
    send: Option<Send>,
}

#[derive(Default)]
pub struct Ivars {
    state: RefCell<State>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "MumbleNeoToolbarDelegate"]
    #[ivars = Ivars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl NSToolbarDelegate for Delegate {
        #[unsafe(method_id(toolbar:itemForItemIdentifier:willBeInsertedIntoToolbar:))]
        fn item_for(&self, _toolbar: &NSToolbar, id: &NSString, _insert: bool) -> Option<Retained<NSToolbarItem>> {
            self.ivars().state.borrow().items.get(&id.to_string()).cloned()
        }

        #[unsafe(method_id(toolbarDefaultItemIdentifiers:))]
        fn default_identifiers(&self, _toolbar: &NSToolbar) -> Retained<NSArray<NSString>> {
            ns_identifiers(&self.ivars().state.borrow().identifiers)
        }

        #[unsafe(method_id(toolbarAllowedItemIdentifiers:))]
        fn allowed_identifiers(&self, _toolbar: &NSToolbar) -> Retained<NSArray<NSString>> {
            ns_identifiers(&self.ivars().state.borrow().identifiers)
        }
    }

    unsafe impl NSMenuDelegate for Delegate {
        #[unsafe(method(menuWillOpen:))]
        fn menu_will_open(&self, menu: &NSMenu) {
            let state = self.ivars().state.borrow();
            let Some((_, item)) = state.menus.iter().find(|(m, _)| &**m == menu) else {
                return;
            };
            if let Some(send) = &state.send {
                send(Action::Open { rev: state.model.rev, item: item.clone() });
            }
        }
    }

    impl Delegate {
        #[unsafe(method(itemPressed:))]
        fn item_pressed(&self, sender: &NSToolbarItem) {
            let state = self.ivars().state.borrow();
            if let Some(send) = &state.send {
                send(Action::Select { rev: state.model.rev, item: sender.itemIdentifier().to_string(), entry: None });
            }
        }

        #[unsafe(method(entryChosen:))]
        fn entry_chosen(&self, sender: &NSMenuItem) {
            let Some(tag) = sender.representedObject().and_then(|o| o.downcast::<NSString>().ok()) else {
                return;
            };
            let tag = tag.to_string();
            let Some((item, entry)) = tag.split_once(SEP) else {
                return;
            };
            let state = self.ivars().state.borrow();
            if let Some(send) = &state.send {
                send(Action::Select { rev: state.model.rev, item: item.to_owned(), entry: Some(entry.to_owned()) });
            }
        }
    }
);

impl Delegate {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(Ivars::default());
        unsafe { msg_send![super(this), init] }
    }
}

thread_local! {
    static DELEGATE: RefCell<Option<Retained<Delegate>>> = const { RefCell::new(None) };
}

fn ns_identifiers(ids: &[String]) -> Retained<NSArray<NSString>> {
    let strings: Vec<Retained<NSString>> = ids.iter().map(|s| NSString::from_str(s)).collect();
    NSArray::from_retained_slice(&strings)
}

fn hidden_supported() -> bool {
    available!(macos = 15.0)
}

fn symbol(name: &str, description: &str) -> Option<Retained<NSImage>> {
    NSImage::imageWithSystemSymbolName_accessibilityDescription(&NSString::from_str(name), Some(&NSString::from_str(description)))
}

/// The toolbar's identifiers for a model: leading items, a flexible space, the rest.
fn identifiers_for(model: &Model) -> Vec<String> {
    let shown = |i: &&Item| i.visible || hidden_supported();
    let mut ids: Vec<String> = model.items.iter().filter(|i| LEADING.contains(&i.id.as_str())).filter(shown).map(|i| i.id.clone()).collect();
    ids.push(unsafe { NSToolbarFlexibleSpaceItemIdentifier }.to_string());
    ids.extend(model.items.iter().filter(|i| !LEADING.contains(&i.id.as_str())).filter(shown).map(|i| i.id.clone()));
    ids
}

/// Separators only between groups: none leading, trailing or doubled.
fn tidy(entries: &[Entry]) -> Vec<&Entry> {
    let mut out: Vec<&Entry> = Vec::new();
    for e in entries {
        let sep = e.kind == EntryKind::Separator;
        if sep && out.last().is_none_or(|l| l.kind == EntryKind::Separator) {
            continue;
        }
        out.push(e);
    }
    while out.last().is_some_and(|l| l.kind == EntryKind::Separator) {
        out.pop();
    }
    out
}

/// `pull_down`: the menu of an NSMenuToolbarItem, which (like a pull-down
/// NSPopUpButton) never shows its first item, so it gets an empty one first.
fn fill_menu(delegate: &Delegate, menu: &NSMenu, item: &str, entries: &[Entry], pull_down: bool, mtm: MainThreadMarker) {
    menu.removeAllItems();
    menu.setAutoenablesItems(false);
    if pull_down {
        let title = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), ns_string!(""), None, ns_string!("")) };
        menu.addItem(&title);
    }
    for e in tidy(entries) {
        let mi = match e.kind {
            EntryKind::Separator => NSMenuItem::separatorItem(mtm),
            // A line of muted text, as the web menu draws it. (A section header,
            // NSMenuItem.sectionHeaderWithTitle, did not show at the top of the menu
            // on macOS 26.)
            EntryKind::Note => {
                let mi = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &NSString::from_str(&e.label), None, ns_string!("")) };
                mi.setEnabled(false);
                mi
            }
            EntryKind::Item | EntryKind::Radio | EntryKind::Checkbox => {
                let mi = unsafe {
                    NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm), &NSString::from_str(&e.label), Some(sel!(entryChosen:)), ns_string!(""))
                };
                unsafe {
                    mi.setTarget(Some(delegate));
                    let tag = NSString::from_str(&format!("{item}{SEP}{}", e.id));
                    mi.setRepresentedObject(Some(&tag));
                }
                if e.kind != EntryKind::Item {
                    mi.setState(if e.checked { NSControlStateValueOn } else { NSControlStateValueOff });
                }
                mi.setEnabled(e.enabled);
                if !e.hint.is_empty() && available!(macos = 14.4) {
                    mi.setSubtitle(Some(&NSString::from_str(&e.hint)));
                }
                if !e.entries.is_empty() {
                    let sub = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str(&e.label));
                    fill_menu(delegate, &sub, item, &e.entries, false, mtm);
                    mi.setSubmenu(Some(&sub));
                }
                mi
            }
        };
        menu.addItem(&mi);
    }
}

/// Creates the toolbar item for `item`, or updates the one there is.
fn update_item(delegate: &Delegate, state: &mut State, item: &Item, mtm: MainThreadMarker) {
    let existing = state.items.get(&item.id).cloned();
    let fresh = match &existing {
        Some(ti) => ti.isKindOfClass(NSMenuToolbarItem::class()) != (item.kind == ItemKind::Menu),
        None => true,
    };
    let ti: Retained<NSToolbarItem> = if fresh {
        let id = NSString::from_str(&item.id);
        let ti: Retained<NSToolbarItem> = match item.kind {
            ItemKind::Menu => {
                let mti = NSMenuToolbarItem::initWithItemIdentifier(NSMenuToolbarItem::alloc(mtm), &id);
                let menu = NSMenu::initWithTitle(NSMenu::alloc(mtm), &NSString::from_str(&item.label));
                menu.setDelegate(Some(ProtocolObject::from_ref(delegate)));
                mti.setMenu(&menu);
                mti.setShowsIndicator(true);
                state.menus.retain(|(_, i)| i != &item.id);
                state.menus.push((menu, item.id.clone()));
                Retained::into_super(mti)
            }
            ItemKind::Button => {
                let ti = NSToolbarItem::initWithItemIdentifier(NSToolbarItem::alloc(mtm), &id);
                unsafe {
                    ti.setTarget(Some(delegate));
                    ti.setAction(Some(sel!(itemPressed:)));
                }
                ti
            }
        };
        ti.setBordered(true);
        state.items.insert(item.id.clone(), ti.clone());
        ti
    } else {
        existing.unwrap()
    };

    let label = NSString::from_str(&item.label);
    ti.setLabel(&label);
    ti.setPaletteLabel(&label);
    ti.setToolTip(Some(&label));
    ti.setImage(symbol(&item.symbol, &item.label).as_deref());
    // A menu that is "on" (the whisper latched to a target) shows its label beside the symbol.
    let title = if item.kind == ItemKind::Menu && item.active { item.label.as_str() } else { "" };
    ti.setTitle(&NSString::from_str(title));
    ti.setEnabled(item.enabled);
    if hidden_supported() {
        ti.setHidden(!item.visible);
    }
    if item.kind == ItemKind::Menu
        && let Some((menu, _)) = state.menus.iter().find(|(_, i)| i == &item.id)
    {
        fill_menu(delegate, menu, &item.id, &item.entries, true, mtm);
    }
}

/// The web view inside the window's content view (wry's parent view holds it).
fn web_view(content: &NSView) -> Option<Retained<NSView>> {
    content.subviews().iter().find(|v| v.class().name().to_str().is_ok_and(|n| n.contains("WebView")))
}

fn set_draws_background(view: &NSView, on: bool) {
    unsafe {
        let value = NSNumber::numberWithBool(on);
        let _: () = msg_send![view, setValue: &*value, forKey: ns_string!("drawsBackground")];
    }
}

/// The translucent sidebar material under the web view (once).
fn install_backdrop(window: &NSWindow, state: &mut State, mtm: MainThreadMarker) {
    if state.backdrop.is_some() {
        return;
    }
    let Some(content) = window.contentView() else {
        return;
    };
    let Some(web) = web_view(&content) else {
        return;
    };
    let effect = NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(mtm), content.bounds());
    effect.setMaterial(NSVisualEffectMaterial::Sidebar);
    effect.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    effect.setState(NSVisualEffectState::FollowsWindowActiveState);
    effect.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable);
    content.addSubview_positioned_relativeTo(&effect, NSWindowOrderingMode::Below, Some(&web));
    set_draws_background(&web, false);
    state.backdrop = Some(effect);
}

fn remove_backdrop(window: &NSWindow, state: &mut State) {
    if let Some(effect) = state.backdrop.take() {
        effect.removeFromSuperview();
        if let Some(web) = window.contentView().as_deref().and_then(web_view) {
            set_draws_background(&web, true);
        }
    }
}

/// Draws `model` on the window (None or no items: removes the toolbar and the backdrop).
pub fn apply(ns_window: *mut std::ffi::c_void, model: Option<Model>, send: Send) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if ns_window.is_null() {
        return;
    }
    let window: &NSWindow = unsafe { &*(ns_window as *const NSWindow) };
    let delegate = DELEGATE.with(|d| d.borrow_mut().get_or_insert_with(|| Delegate::new(mtm)).clone());

    let model = model.filter(|m| !m.items.is_empty());
    let Some(model) = model else {
        let mut state = delegate.ivars().state.borrow_mut();
        if state.toolbar.take().is_some() {
            window.setToolbar(None);
        }
        remove_backdrop(window, &mut state);
        state.identifiers.clear();
        state.model = Model::default();
        window.setAppearance(None);
        return;
    };

    // The page's theme, not the system's: the material and the title bar match the page's text.
    let name = match model.appearance.as_str() {
        "dark" => Some(unsafe { NSAppearanceNameDarkAqua }),
        "light" => Some(unsafe { NSAppearanceNameAqua }),
        _ => None,
    };
    window.setAppearance(name.and_then(NSAppearance::appearanceNamed).as_deref());

    let rebuild = {
        let mut state = delegate.ivars().state.borrow_mut();
        state.send = Some(send);
        for item in &model.items {
            update_item(&delegate, &mut state, item, mtm);
        }
        let ids = identifiers_for(&model);
        state.model = model;
        install_backdrop(window, &mut state, mtm);
        let rebuild = state.toolbar.is_none() || state.identifiers != ids;
        state.identifiers = ids;
        rebuild
    };
    if rebuild {
        // Built outside the borrow: the toolbar asks the delegate for its items.
        let toolbar = NSToolbar::initWithIdentifier(NSToolbar::alloc(mtm), ns_string!("MumbleNeoToolbar"));
        toolbar.setAllowsUserCustomization(false);
        toolbar.setAutosavesConfiguration(false);
        toolbar.setDisplayMode(NSToolbarDisplayMode::IconOnly);
        toolbar.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        window.setToolbarStyle(NSWindowToolbarStyle::Unified);
        window.setToolbar(Some(&toolbar));
        delegate.ivars().state.borrow_mut().toolbar = Some(toolbar);
    }
}

/// Debug: performs a toolbar action through AppKit, as a click would. `target` is
/// "item" (press a button), "item/entry" (choose a menu entry) or "open:item"
/// (pop the item's menu up under it for `hold` seconds, then close it).
pub fn perform(target: &str, hold: f64) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(delegate) = DELEGATE.with(|d| d.borrow().clone()) else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    if let Some(item) = target.strip_prefix("open:") {
        let (menu, ti) = {
            let state = delegate.ivars().state.borrow();
            let Some((menu, _)) = state.menus.iter().find(|(_, i)| i == item) else {
                return;
            };
            (menu.clone(), state.items.get(item).cloned())
        };
        // Close it after `hold` seconds: a timer that fires in the menu's tracking run loop mode.
        let closing = menu.clone();
        let timer = unsafe {
            objc2_foundation::NSTimer::timerWithTimeInterval_repeats_block(
                hold,
                false,
                &block2::RcBlock::new(move |_| closing.cancelTracking()),
            )
        };
        unsafe { objc2_foundation::NSRunLoop::currentRunLoop().addTimer_forMode(&timer, objc2_foundation::NSRunLoopCommonModes) };
        // Under the toolbar item when AppKit tells us where it is, else at the window's top left.
        let view: Option<Retained<NSView>> = ti.and_then(|ti| unsafe { msg_send![&*ti, _view] });
        match view {
            Some(v) => {
                let at = NSPoint::new(0.0, if v.isFlipped() { v.bounds().size.height + 4.0 } else { -4.0 });
                menu.popUpMenuPositioningItem_atLocation_inView(None, at, Some(&v));
            }
            None => {
                menu.popUpMenuPositioningItem_atLocation_inView(None, NSPoint::new(80.0, 600.0), None);
            }
        }
        return;
    }
    let (item, entry) = match target.split_once('/') {
        Some((i, e)) => (i, Some(e)),
        None => (target, None),
    };
    let found = {
        let state = delegate.ivars().state.borrow();
        match entry {
            None => state.items.get(item).map(|ti| Retained::into_super(Retained::into_super(ti.clone()))),
            Some(entry) => state.menus.iter().find(|(_, i)| i == item).and_then(|(menu, _)| {
                let tag = format!("{item}{SEP}{entry}");
                menu.itemArray().iter().find(|mi| {
                    mi.representedObject().and_then(|o| o.downcast::<NSString>().ok()).is_some_and(|s| s.to_string() == tag)
                }).map(|mi| Retained::into_super(Retained::into_super(mi)))
            }),
        }
    };
    let Some(sender) = found else {
        eprintln!("native chrome (dev): no toolbar target {target:?}");
        return;
    };
    let action = if entry.is_some() { sel!(entryChosen:) } else { sel!(itemPressed:) };
    let sender: &AnyObject = &sender;
    unsafe { app.sendAction_to_from(action, Some(&delegate), Some(sender)) };
}
