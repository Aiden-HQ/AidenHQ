package main

import "testing"

// A membership lookup overtaken by a newer change is not emitted: the generation it read is no longer current, so its member list
// can't clear aiden_suspended after the newer group_changed.
func TestCurrentGenWhileDropsASupersededLookup(t *testing.T) {
	h := &handler{}
	g := h.nextGen("1203630@g.us")
	called := false
	if !h.currentGenWhile("1203630@g.us", g, func() { called = true }) {
		t.Fatal("the current generation's emit must run")
	}
	if !called {
		t.Fatal("the emit did not run for a current generation")
	}
	h.nextGen("1203630@g.us") // a newer change arrives before the lookup emits
	called = false
	if h.currentGenWhile("1203630@g.us", g, func() { called = true }) {
		t.Fatal("a superseded lookup must not emit")
	}
	if called {
		t.Fatal("the emit ran for a superseded generation")
	}
}
