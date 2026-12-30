extends SceneTree
## Used by the Rust loopback test only. Run against a disposable local town.

const Client = preload("res://world_client.gd")
var viewer := preload("res://main.tscn").instantiate()
var visitor := Client.new()
var moved := false
var action := -1
var acknowledged := false
var panning := false
var first_tick := -1
var initial_x := 0.0


func _initialize() -> void:
	if OS.get_cmdline_user_args().size() != 1:
		quit(1)
		return
	root.add_child(viewer)
	root.add_child(visitor)
	visitor.action_result.connect(_result)
	visitor.rejected.connect(func(reason: String): push_error("Rejected " + reason))
	visitor.disconnected.connect(func(): push_error("Visitor disconnected"))
	visitor.updated.connect(_player_frame)
	viewer.client.updated.connect(_public_frame)
	create_timer(12.0).timeout.connect(_timeout)
	if visitor.join_world(OS.get_cmdline_user_args()[0], "town", "town") != OK:
		quit(3)


func _timeout() -> void:
	push_error("player=%d observer=%d moved=%s acknowledged=%s panning=%s" % [
		visitor.tick, viewer.client.tick, moved, acknowledged, panning])
	push_error("status=%s" % viewer.status)
	quit(2)


func _player_frame() -> void:
	var me: Dictionary = visitor.players[visitor.player_id]
	if first_tick == -1:
		if visitor.reconnect_token.is_empty() or visitor.personal.is_empty():
			quit(4)
			return
		first_tick = visitor.tick
		initial_x = me.x
		visitor.walk(Vector2.RIGHT)
	elif not moved and me.x > initial_x:
		moved = true
		action = visitor.act("take", "h528")


func _result(seq: int, code: String, _server_tick: int) -> void:
	acknowledged = seq == action and code != ""


func _public_frame() -> void:
	var client = viewer.client
	if not client.personal.is_empty() or not client.reconnect_token.is_empty():
		quit(5)
		return
	if not panning and acknowledged and client.players.has(visitor.player_id):
		panning = true
		client.look(Vector2.ZERO)
	elif panning and client.camera.x == 0 and client.players.is_empty():
		print("Godot loopback passed")
		quit()
