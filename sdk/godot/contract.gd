extends SceneTree
## Headless, no network access. Rust verifies the same wire messages in protocol/fields_tests.rs.

const Client = preload("res://world_client.gd")


func _initialize() -> void:
	var wire: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://contract.json"))
	var client := Client.new()
	client._receive(wire.first)
	client._receive(wire.delta)
	var expected := Client.new()
	expected._receive(wire.last)
	var ok := (client.players == expected.players and client.entities == expected.entities
			and client.tick == expected.tick and client.game == expected.game
			and client.online_count == expected.online_count and client.camera == expected.camera)
	# Ignore deltas after a gap, and discard unknown-ID patches.
	client._receive(wire.delta)
	ok = ok and client.tick == -1 and client.entities.is_empty()
	client._receive(wire.first)
	wire.delta.entities.patch[0].id = "hidden"
	client._receive(wire.delta)
	ok = ok and client.tick == -1 and client.entities.is_empty()
	wire.last.tickMs = 125
	client._receive(wire.last)
	ok = ok and client.tick_ms == 125 and client.entities == expected.entities
	client.free()
	expected.free()
	if ok:
		print("Godot fields contract passed")
	else:
		push_error("Godot fields contract failed")
	quit(0 if ok else 1)
