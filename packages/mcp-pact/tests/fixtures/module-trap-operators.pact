(namespace "free")

(module module-trap-operators GOVERNANCE
  @doc "Operators called with three arguments."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  (defun bad-sub:integer (a:integer b:integer c:integer) (- a b c))
  (defun bad-mul:integer (a:integer b:integer c:integer) (* a b c))
  (defun bad-div:decimal (a:decimal b:decimal c:decimal) (/ a b c))
  (defun bad-and:bool (a:bool b:bool c:bool) (and a b c))
  (defun bad-or:bool (a:bool b:bool c:bool) (or a b c))

  (defun fine:integer (a:integer b:integer)
    (+ (- a) (fold (+) 0 (map (* 2) [a b]))))
)
