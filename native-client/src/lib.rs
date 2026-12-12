mod bridge;
mod markup;
mod media_preview;
mod ui;
mod workspace;

use nsh_core::desktop::{TitleBarOptions, TitleBarStyle, WindowAttributes};
use nsh_core::{element::desktop::window as app_window, prelude::*};
use std::sync::{Arc, Mutex};

#[native_module("lofibot/native")]
fn native(registry: &mut Registry) {
    registry.assets(assets!());
    registry.register::<App>();
}

#[component]
pub fn App() -> impl IntoElement {
    let state = signal(bridge::ClientState::default());
    let draft = signal(String::new());
    let selected_tab = signal(workspace::PanelTab::Activity);
    let (commands, events) = bridge::start();
    let events = Arc::new(Mutex::new(events));
    spawn(async move {
        loop {
            let events = events.clone();
            let Ok(event) =
                blocking(move || events.lock().expect("bridge events lock").recv()).await
            else {
                break;
            };
            let Ok(event) = event else { break };
            state.update(|state| state.apply(event));
        }
    });
    let mut attributes = WindowAttributes::default();
    attributes.title = Some("LofiBot".into());
    attributes.min_size = Some(Some(nsh_core::geometry::Size::new(px(960.0), px(560.0))));
    let mut title_bar = TitleBarOptions::default();
    title_bar.style = TitleBarStyle::Hidden;
    attributes.title_bar = Some(title_bar);
    app_window()
        .id("main")
        .attributes(attributes)
        .content(move || workspace::view(state, draft, selected_tab, commands.clone()))
}
