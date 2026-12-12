use nsh_base::{MenuButtonItem, button, menu_button};
use nsh_core::{color::rgb, element::ImageSrc, prelude::*};

pub(crate) fn foreground() -> Hsla {
    rgb(0x202020).into()
}
pub(crate) fn secondary() -> Hsla {
    rgb(0x686868).into()
}
pub(crate) fn placeholder() -> Hsla {
    rgb(0x9b9b9b).into()
}
pub(crate) fn canvas() -> Hsla {
    rgb(0xf9f9f9).into()
}
pub(crate) fn sidebar() -> Hsla {
    rgb(0xf2f2f2).into()
}
pub(crate) fn panel() -> Hsla {
    rgb(0xf9f9f9).into()
}
pub(crate) fn border() -> Hsla {
    rgb(0xe6e6e6).into()
}
pub(crate) fn selected() -> Hsla {
    rgb(0xe4e4e4).into()
}
pub(crate) fn muted() -> Hsla {
    rgb(0xefefef).into()
}
pub(crate) fn accent() -> Hsla {
    rgb(0x202020).into()
}

#[derive(Clone, Copy)]
pub(crate) enum Icon {
    Search,
    Sort,
    File,
    Folder,
    Media,
    Plus,
    Close,
    Chevron,
    Clock,
    Computer,
    Settings,
    ArrowUp,
    Microphone,
    Waveform,
}

pub(crate) fn icon(kind: Icon, size: f32) -> impl IntoElement {
    icon_color(kind, size, "#292929")
}

pub(crate) fn icon_color(kind: Icon, size: f32, stroke: &'static str) -> impl IntoElement {
    let path = match kind {
        Icon::File => "<path d='M6 3h8l4 4v14H6zM14 3v5h4M9 13h6m-6 4h6'/>",
        Icon::Media => {
            "<rect x='3' y='4' width='18' height='16' rx='3'/><path d='m4 16 5-5 4 4 3-3 5 5'/><circle cx='15.5' cy='8.5' r='1'/>"
        }
        Icon::Folder => "<path d='M3 6h7l2 2h9v12H3z'/>",
        Icon::Sort => "<path d='M4 6h16M7 12h10m-7 6h4'/>",
        Icon::Search => "<circle cx='10.5' cy='10.5' r='6.5'/><path d='m16 16 5 5'/>",
        Icon::Plus => "<path d='M12 4v16M4 12h16'/>",
        Icon::Close => "<path d='m6 6 12 12M18 6 6 18'/>",
        Icon::Chevron => "<path d='m9 5 7 7-7 7'/>",
        Icon::Clock => "<circle cx='12' cy='12' r='9'/><path d='M12 6v6H8'/>",
        Icon::Computer => {
            "<rect x='3' y='4' width='18' height='13' rx='2'/><path d='M12 17v4M7 21h10'/>"
        }
        Icon::Settings => {
            "<path d='M10 3h4l.8 2.5 2 .9 2.4-1 2 3.4-1.7 2v2.4l1.7 2-2 3.4-2.4-1-2 .9L14 21h-4l-.8-2.5-2-.9-2.4 1-2-3.4 1.7-2v-2.4L2.8 8.8l2-3.4 2.4 1 2-.9z'/><circle cx='12' cy='12' r='3'/>"
        }
        Icon::ArrowUp => "<path d='M12 20V4m-6 6 6-6 6 6'/>",
        Icon::Microphone => {
            "<rect x='9' y='2.5' width='6' height='12' rx='3'/><path d='M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3'/>"
        }
        Icon::Waveform => "<path d='M4 10v4m4-7v10m4-13v16m4-13v10m4-7v4'/>",
    };
    svg(ImageSrc::svg_markup(&format!("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='{stroke}' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'>{path}</svg>")))
        .w(px(size)).h(px(size)).flex_shrink_0()
}

pub(crate) fn icon_button(
    label: &'static str,
    kind: Icon,
    on_press: impl Fn() + 'static,
) -> impl IntoElement {
    button()
        .accessibility_label(label)
        .on_press(on_press)
        .w(px(36.0))
        .h(px(36.0))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .rounded(px(18.0))
        .bg(surface())
        .border_1()
        .border_color(border())
        .hover(|style| style.bg(muted()))
        .child(icon(kind, 20.0))
}

pub(crate) fn pill(label: &'static str, on_press: impl Fn() + 'static) -> nsh_base::ButtonElement {
    button()
        .on_press(on_press)
        .px(px(16.0))
        .h(px(36.0))
        .items_center()
        .justify_center()
        .rounded(px(18.0))
        .bg(surface())
        .border_1()
        .border_color(border())
        .hover(|style| style.bg(muted()))
        .child(text(label).text_color(foreground()).text_size(px(14.0)))
}

pub(crate) fn surface() -> Hsla {
    rgb(0xffffff).into()
}

pub(crate) fn card() -> View {
    view()
        .bg(surface())
        .rounded(px(12.0))
        .border_1()
        .border_color(border())
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct LibraryOptions {
    pub by_name: bool,
    pub ascending: bool,
    pub by_type: bool,
    pub dates: DateFilters,
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) struct DateFilters {
    pub today: bool,
    pub week: bool,
    pub earlier: bool,
}

impl DateFilters {
    pub fn active(self) -> bool {
        self.today || self.week || self.earlier
    }

    pub fn includes(self, period: Period) -> bool {
        !self.active()
            || match period {
                Period::Today => self.today || self.week,
                Period::Week => self.week,
                Period::Earlier => self.earlier,
            }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Period {
    Today,
    Week,
    Earlier,
}

pub(crate) fn library_sort(options: Signal<LibraryOptions>) -> impl IntoElement {
    use MenuButtonItem as Item;
    menu_button()
        .accessibility_label("排序和筛选")
        .items(move || {
            let o = options.get();
            vec![
                Item::submenu(
                    "排序方式",
                    [
                        Item::new("date", "日期").checked(!o.by_name),
                        Item::new("name", "名称").checked(o.by_name),
                    ],
                ),
                Item::submenu(
                    "顺序",
                    [
                        Item::new("ascending", "升序").checked(o.ascending),
                        Item::new("descending", "降序").checked(!o.ascending),
                    ],
                ),
                Item::submenu(
                    "分组方式",
                    [
                        Item::new("time", "时间").checked(!o.by_type),
                        Item::new("type", "类型").checked(o.by_type),
                    ],
                ),
                Item::submenu(
                    "筛选条件",
                    [
                        Item::new("today", "今天").checked(o.dates.today),
                        Item::new("week", "最近 7 天").checked(o.dates.week),
                        Item::new("earlier", "更早").checked(o.dates.earlier),
                    ],
                ),
            ]
        })
        .on_select(move |choice: &SharedString| {
            options.update(|o| match choice.as_str() {
                "date" => o.by_name = false,
                "name" => o.by_name = true,
                "ascending" => o.ascending = true,
                "descending" => o.ascending = false,
                "type" => o.by_type = true,
                "time" => o.by_type = false,
                "today" => o.dates.today ^= true,
                "week" => o.dates.week ^= true,
                "earlier" => o.dates.earlier ^= true,
                _ => (),
            })
        })
        .w(px(26.0))
        .h(px(26.0))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .rounded(px(13.0))
        .hover(|style| style.bg(muted()))
        .child(icon_color(Icon::Sort, 17.0, "#686868"))
}

pub(crate) fn composer_add(on_press: impl Fn() + 'static) -> impl IntoElement {
    menu_button()
        .accessibility_label("输入框操作")
        .items(vec![MenuButtonItem::new("project", "连接项目")])
        .on_select(move |_: &SharedString| on_press())
        .w(px(28.0))
        .h(px(28.0))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .rounded(px(14.0))
        .bg(muted())
        .border_1()
        .border_color(border())
        .hover(|style| style.bg(selected()))
        .child(icon_color(Icon::Plus, 20.0, "#737373"))
}

pub(crate) fn composer_action(
    label: &'static str,
    kind: Icon,
    dark: bool,
) -> nsh_base::ButtonElement {
    button()
        .accessibility_label(label)
        .w(px(28.0))
        .h(px(28.0))
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .rounded(px(14.0))
        .bg(if dark { accent() } else { muted() })
        .border_1()
        .border_color(if dark { accent() } else { border() })
        .child(icon_color(
            kind,
            17.0,
            if dark { "#ffffff" } else { "#737373" },
        ))
}
