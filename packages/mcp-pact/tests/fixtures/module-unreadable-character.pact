(namespace "free")

(module module-unreadable-character GOVERNANCE
  @doc "One character outside Latin-1, in a comment."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  ; a comment with a long dash — in it
  (defun hello:string () "world")
)
