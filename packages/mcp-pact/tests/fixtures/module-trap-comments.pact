(namespace "free")

(module module-trap-comments GOVERNANCE
  @doc "Every trap below is inside a comment or a string: none is code. \
       \(+ 1 2 3) and (try false (write t k v)) in a continued docstring."

  (defcap GOVERNANCE ()
    (enforce-keyset "test-keyset"))

  ;; (+ a b c) would fail, and so would (try false (insert t k {}))
  ;; (let ((abs 1)) abs)  (enforce (= (pact-id) "x") "no")
  ;; (defcap GOVERNANCE () true)  (create-pact-guard "g")
  (defun describe:string ()
    @doc "Never write (+ 1 2 3) or (enforce (> (at 'v (read t k)) 0) \"no\")"
    "use (+ a (+ b c)), not (+ a b c); avoid (create-module-guard \"g\")")

  (defun lists:[integer] (a:[integer] b:[integer])
    @doc "Two list arguments are two arguments."
    (+ [1 2 3] (+ a b)))

  (defun update-balance:integer (x:integer)
    @doc "A name that merely starts with a DML word."
    (try 0 (update-balance (- x 1))))
)
