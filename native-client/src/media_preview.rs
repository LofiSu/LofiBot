// A square RGBA preview at this size occupies 768 KiB once base64 encoded,
// leaving space for JSON framing in the desktop bridge's 1 MiB response.
pub(crate) const SIDE: usize = 384;
