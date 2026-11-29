(namespace "free")

(module module-trap-governance OPEN
  @doc "Anyone can replace this module."

  (defcap OPEN ()
    @doc "Governance."
    true)

  (defcap INTERNAL ()
    @doc "A true-bodied capability that is NOT the governance."
    true)

  (defun hello:string () "world")
)
