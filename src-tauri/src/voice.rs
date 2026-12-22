//! Voice mode: note appended to a turn when the user directs the agent by voice.

pub(crate) const VOICE_TURN_NOTE: &str = "[Claake voice mode: the user is directing you by voice, like a lead talking to their developer. Do the task fully as usual and keep your normal written answer. At the very end of your final answer, add one spoken report inside <spoken>...</spoken>: 2 to 4 short sentences in the user's language saying what you did, the state (tests, build), any blocker, and what you need from the user. Inside it: no code, no paths, no markdown, no lists; name files by their short name; if you need a decision, ask one question with numbered options. Never write <spoken> anywhere else.]";

/// Voice note of the Taff spaces: a conversation, not a report. The spoken part comes first, so it is heard early.
const TALK_NOTE: &str = "[The user is talking to you and hears your answer. Begin each message with what you say aloud, inside <spoken>...</spoken>: 1 to 3 short sentences in the user's language, as in a conversation, with the answer first. When you need to look something up before you answer, first say so in a few words. Inside it: no list, no Markdown, no address, and numbers and times written as people say them. After it, write only what is worth reading on the screen: a list, a table, a text to send. Write nothing more when the spoken part says it all. If you need an answer, end the spoken part with one question.]";

pub(crate) fn turn_note(workspace: &std::path::Path) -> &'static str {
    if claakecode_app::space_policy::space_policy(workspace).is_some() {
        TALK_NOTE
    } else {
        VOICE_TURN_NOTE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_asks_for_one_spoken_block() {
        assert!(TALK_NOTE.contains("<spoken>...</spoken>"));
        assert_eq!(turn_note(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))), VOICE_TURN_NOTE);
        assert!(VOICE_TURN_NOTE.contains("<spoken>...</spoken>"));
        assert!(VOICE_TURN_NOTE.starts_with('[') && VOICE_TURN_NOTE.ends_with(']'));
    }
}
