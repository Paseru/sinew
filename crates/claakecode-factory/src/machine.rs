use serde::{Deserialize, Serialize};
#[derive(Copy, Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
pub enum Stage {
    #[default]
    AwaitingPolicyApproval,
    Spec,
    AwaitingSpecApproval,
    Contract,
    AwaitingContractApproval,
    Implement,
    AwaitingInfraApproval,
    Review,
    Integrate,
    Escalated,
    Aborted,
    Done,
}
use Stage::*;
pub enum Event {
    Approve,
    Amend,
    Output,
    Changed,
    Reject,
    Abort,
}
impl Stage {
    pub fn active(self) -> bool {
        matches!(self, Spec | Contract | Implement | Review | Integrate)
    }
    pub fn terminal(self) -> bool {
        matches!(self, Done | Aborted)
    }
    pub fn step(self, event: Event) -> anyhow::Result<Self> {
        use Event::*;
        Ok(match (self, event) {
            (_, Abort) if !self.terminal() => Aborted,
            (AwaitingPolicyApproval, Approve) | (AwaitingSpecApproval, Amend) => Spec,
            (Spec, Output) => AwaitingSpecApproval,
            (AwaitingSpecApproval, Approve) | (AwaitingContractApproval, Amend) => Contract,
            (Contract, Output) => AwaitingContractApproval,
            (AwaitingContractApproval, Approve)
            | (AwaitingInfraApproval, Amend)
            | (Review, Reject)
            | (Integrate, Reject) => Implement,
            (Implement, Changed) => AwaitingInfraApproval,
            (Implement, Output) | (AwaitingInfraApproval, Approve) => Review,
            (Review, Output) => Integrate,
            (Integrate, Output) => Done,
            _ => anyhow::bail!("Invalid Factory transition: {self:?}"),
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use Event::*;
    #[test]
    fn no_worker_can_approve() {
        for s in [
            AwaitingPolicyApproval,
            AwaitingSpecApproval,
            AwaitingContractApproval,
            AwaitingInfraApproval,
            Escalated,
            Done,
            Aborted,
        ] {
            assert!(s.step(Output).is_err());
        }
    }
    #[test]
    fn review_and_clean_check_required() {
        let mut s = AwaitingPolicyApproval;
        for e in [
            Approve, Output, Approve, Output, Approve, Changed, Approve, Reject, Output, Output,
        ] {
            s = s.step(e).unwrap();
        }
        assert_eq!(s, Integrate);
        assert_eq!(s.step(Reject).unwrap(), Implement);
        assert_eq!(s.step(Output).unwrap(), Done);
    }
}
