//! What a turn needs before it starts in a Taff space. The limits themselves are in `claakecode_taff::policy`.

use crate::*;
use claakecode_app::space_policy::space_policy;

/// RLM runs outside the sandbox of the space, so no entry point (window, phone) can start it there.
pub(crate) fn refuse_rlm(workspace: &Path) -> std::result::Result<(), String> {
    match space_policy(workspace) {
        Some(_) => Err("this conversation type is not available in Claake Taff: start a normal conversation".into()),
        None => Ok(()),
    }
}

/// The user picks documents anywhere, but the agent only opens the space: copies them into it.
/// Images need no copy, the message carries them.
pub(crate) fn adopt_attachments(
    workspace: &Path,
    attachments: &mut [AttachmentInput],
) -> std::result::Result<(), String> {
    let Some(policy) = space_policy(workspace) else { return Ok(()) };
    for attachment in attachments {
        let picked = turns::resolve_attachment_path(workspace, &attachment.path);
        if turns::supported_image_media_type(&picked).is_none() {
            attachment.path = policy.adopt_document(&picked).map_err(error_to_string)?.display().to_string();
        }
    }
    Ok(())
}

/// A file of the space that the app itself reads or writes must not be a link to somewhere else.
pub(crate) fn ensure_inside(workspace: &Path, path: &Path) -> Result<()> {
    space_policy(workspace).map_or(Ok(()), |policy| policy.ensure_inside(path))
}
