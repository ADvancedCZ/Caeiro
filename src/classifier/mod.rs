#[derive(Debug, PartialEq)]
pub(crate) enum Intent {
    Ignore,
    AskOwner,
    Answer(&'static str),
    CheckRecords,
}

// A deliberately closed set of fixture sentences. Never infer authority from text.
pub(crate) fn classify(body: &str) -> Intent {
    match body.trim() {
        "收到，谢谢！" => Intent::Ignore,
        "评审几点开始？在哪个会议室？" => Intent::Answer("review"),
        "这周能交付吗？" => Intent::Answer("release"),
        "请帮忙核对一下验收记录，有几项没通过？" => Intent::CheckRecords,
        _ => Intent::AskOwner,
    }
}
