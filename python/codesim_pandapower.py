"""Backend of the CodeSim viewer for pandapower networks: topology and power flow (``runpp``).

Speaks the line-delimited JSON protocol of the codesimpy backend, and needs only pandapower
in the selected interpreter (imported when a network is loaded). Systems are

* a few pandapower example networks,
* ``.json`` files of the user workspace written by ``pandapower.to_json``,
* functions in ``.py`` files of the user workspace that take no arguments and are annotated
  ``-> pp.pandapowerNet``. Files are parsed to find them, and run only when one is loaded.
"""

from __future__ import annotations

import ast
import importlib.util
import inspect
import json
import math
import re
import sys
import traceback
from pathlib import Path
from time import perf_counter
from typing import Any


class PandapowerSystem:
    """One loaded network and its last power flow."""

    # Table -> (label, frontend kind, icon, sign of the result as an injection, parameters)
    DEVICES = {
        "ext_grid": ("External grid", "grid", "grid", 1, ("vm_pu", "va_degree")),
        "gen": ("Generator", "generator", "generator", 1, ("p_mw", "vm_pu", "sn_mva")),
        "sgen": ("Static generator", "sgen", "converter", 1, ("p_mw", "q_mvar", "sn_mva", "type")),
        "asymmetric_sgen": ("Asymmetric generator", "sgen", "converter", 1, (
            "p_a_mw", "q_a_mvar", "p_b_mw", "q_b_mvar", "p_c_mw", "q_c_mvar")),
        "storage": ("Storage", "storage", "storage", -1, ("p_mw", "q_mvar", "max_e_mwh", "soc_percent")),
        "motor": ("Motor", "motor", "motor", -1, ("pn_mech_mw", "cos_phi", "loading_percent")),
        "load": ("Load", "load", "load", -1, ("p_mw", "q_mvar", "scaling")),
        "asymmetric_load": ("Asymmetric load", "load", "load", -1, (
            "p_a_mw", "q_a_mvar", "p_b_mw", "q_b_mvar", "p_c_mw", "q_c_mvar")),
        "ward": ("Ward", "load", "load", -1, ("ps_mw", "qs_mvar", "pz_mw", "qz_mvar")),
        "xward": ("Extended ward", "load", "load", -1, (
            "ps_mw", "qs_mvar", "pz_mw", "qz_mvar", "r_ohm", "x_ohm", "vm_pu")),
        "shunt": ("Shunt", "capacitor", "capacitor", -1, ("p_mw", "q_mvar", "vn_kv", "step")),
    }
    # Table -> (label, icon, from column, to column, result suffixes, switch type, parameters)
    BRANCHES = {
        "line": ("Line", "", "from_bus", "to_bus", ("from", "to"), "l", (
            "length_km", "r_ohm_per_km", "x_ohm_per_km", "c_nf_per_km", "max_i_ka", "std_type")),
        "trafo": ("Transformer", "transformer", "hv_bus", "lv_bus", ("hv", "lv"), "t", (
            "sn_mva", "vn_hv_kv", "vn_lv_kv", "vk_percent", "vkr_percent", "shift_degree", "tap_pos", "std_type")),
        "impedance": ("Impedance", "", "from_bus", "to_bus", ("from", "to"), "", (
            "rft_pu", "xft_pu", "sn_mva")),
        "dcline": ("DC line", "", "from_bus", "to_bus", ("from", "to"), "", (
            "p_mw", "loss_percent", "loss_mw", "vm_from_pu", "vm_to_pu")),
    }
    UNITS = {"mw": "MW", "mvar": "Mvar", "mva": "MVA", "kv": "kV", "ka": "kA", "km": "km", "ohm": "ohm",
             "pu": "pu", "percent": "%", "degree": "deg", "mwh": "MWh"}

    def __init__(self, name: str, net: Any, source: dict[str, Any], layoutFile: Path | None) -> None:
        if not hasattr(net, "bus") or not hasattr(net, "ext_grid"):
            raise TypeError(f"{name}: expected a pandapower network, got {type(net).__name__}")
        self.name, self.net, self.sourceReference, self.layoutFile = name, net, source, layoutFile
        self.powerFlow: dict[str, Any] = {"available": False}
        drawn = {"bus", "switch", "trafo3w", "measurement", "poly_cost", "pwl_cost", "controller", "group",
                 "bus_geodata", "line_geodata", *self.DEVICES, *self.BRANCHES}
        #: Tables with elements at buses that are not drawn (the power flow includes them).
        self.undrawn = [
            key for key, table in net.items()
            if key not in drawn and not key.startswith(("_", "res_")) and hasattr(table, "columns") and len(table)
            and {"bus", "from_bus", "bus_dc", "hv_bus"} & set(table.columns)]

    def getDescriptor(self) -> dict[str, Any]:
        """The frontend descriptor: topology, parameters and the last power flow."""
        net, source = self.net, self.sourceReference
        components: list[dict[str, Any]] = []
        connections: list[dict[str, Any]] = []
        # (table, index, label, kind, icon, parameters) of every drawn node.
        elements = [("bus", index, "Bus", "bus", "bus", ("vn_kv", "type", "zone")) for index in net.bus.index]
        if "trafo3w" in net:  # a three-winding transformer is a star: three branches to one node
            elements += [("trafo3w", index, "Transformer 3W", "bus", "bus", (
                "sn_hv_mva", "sn_mv_mva", "sn_lv_mva", "vn_hv_kv", "vn_mv_kv", "vn_lv_kv", "tap_pos", "std_type"))
                for index in net.trafo3w.index]
        for table, (label, kind, icon, _, names) in self.DEVICES.items():
            if table in net:
                elements += [(table, index, label, kind, icon, names) for index in net[table].index]
        branches = [(table, index, *self.BRANCHES[table]) for table in self.BRANCHES if table in net
                    for index in net[table].index]
        openAt = set()  # (switch type, element, bus) of the open switches at branches
        for index in net.switch.index:
            row = net.switch.loc[index]
            if row["et"] == "b":
                branches.append(("switch", index, "Switch", "switch", "bus", "element", (), "", ("type", "z_ohm")))
            elif not row["closed"]:
                openAt.add((row["et"], int(row["element"]), int(row["bus"])))

        for table, index, label, kind, icon, names in elements:
            row = net[table].loc[index]
            given = row.get("name")
            component = {
                "id": f"{table}-{index}".replace("_", "-"),
                "name": f"{label} {index}" if given is None or given != given or given == "" else str(given),
                "className": f"pandapower.{table}", "kind": kind, "icon": icon, "portType": "",
                "parameters": [
                    {"id": name, "label": name, "value": row[name], "group": label,
                     "unit": self.UNITS.get(name.rsplit("_", 1)[-1], "")}
                    for name in names if name in row.index and row[name] is not None and row[name] == row[name]],
                "classSource": source, "instanceSource": source,
            }
            if table == "shunt" and row["q_mvar"] > 0:  # a reactor
                component.update(kind="load", icon="load")
            if not bool(row.get("in_service", True)):
                component["outOfService"] = True
            components.append(component)
            if table == "trafo3w":
                for side in ("hv", "mv", "lv"):
                    bus = int(row[f"{side}_bus"])
                    connections.append({
                        "id": f"trafo3w-{index}-{side}", "name": f"{component['name']} {side.upper()}",
                        "source": f"bus-{bus}", "target": component["id"], "icon": "transformer",
                        "sourceHandle": "right", "targetHandle": "left", "parameters": [],
                        "sourceReference": source,
                        **({"outOfService": True} if "outOfService" in component
                           or ("t3", int(index), bus) in openAt else {}),
                    })
            elif table != "bus":
                connections.append({
                    "id": f"{component['id']}-terminal", "name": "Terminal", "source": f"bus-{int(row['bus'])}",
                    "target": component["id"], "sourceHandle": "bottom", "targetHandle": "top", "parameters": [],
                    "sourceReference": source,
                    **({"outOfService": True} if "outOfService" in component else {}),
                })

        for table, index, label, icon, fromColumn, toColumn, _, switchType, names in branches:
            row = net[table].loc[index]
            start, stop = int(row[fromColumn]), int(row[toColumn])
            given = row.get("name")
            inService = bool(row["closed"]) if table == "switch" else bool(row.get("in_service", True)) and not {
                (switchType, int(index), start), (switchType, int(index), stop)} & openAt
            connections.append({
                "id": f"{table}-{index}",
                "name": f"{label} {index}" if given is None or given != given or given == "" else str(given),
                "source": f"bus-{start}", "target": f"bus-{stop}", "sourceHandle": "right", "targetHandle": "left",
                "parameters": [
                    {"id": name, "label": name, "value": row[name], "group": label,
                     "unit": self.UNITS.get(name.rsplit("_", 1)[-1], "")}
                    for name in names if name in row.index and row[name] is not None and row[name] == row[name]],
                "sourceReference": source,
                **({"icon": icon} if icon else {}), **({} if inService else {"outOfService": True}),
            })

        descriptor = {
            "schemaVersion": 1, "capabilities": ["powerFlow"],
            "system": {
                "id": re.sub(r"[^a-zA-Z0-9_-]", "-", self.name).lower(), "name": self.name,
                "className": "pandapower.pandapowerNet", "parameterNames": [], "parameters": [], "source": source,
            },
            "components": components, "connections": connections, "signals": [], "simulationData": {},
            "measurements": {}, "smallSignal": {}, "interactionAnalysis": {}, "rmsSimulation": {},
            "powerFlow": self.powerFlow,
        }
        if self.layoutFile is not None and self.layoutFile.is_file():
            try:
                descriptor["layout"] = json.loads(self.layoutFile.read_text(encoding="utf-8"))
            except ValueError:  # damaged: the automatic layout is used
                pass
        return descriptor

    def runPowerFlow(self) -> dict[str, Any]:
        """Solve ``runpp`` (with the options of ``pp.set_user_pf_options``) and convert the results.

        Per unit on ``sn_mva`` and the rated voltage of each bus; a result pandapower does not
        give (NaN: elements out of service, ideal switches) is left out.
        """
        net = self.net
        result: dict[str, Any] = {
            "available": True, "converged": False, "message": "", "residual": None,
            "Sbase": float(net.sn_mva) * 1e6, "Vbase": float(net.bus.vn_kv.max()) * 1e3,
            "buses": {}, "components": {}, "connections": {},
        }
        self.powerFlow = result
        try:
            import pandapower

            pandapower.runpp(net)
        except Exception as error:  # report the failure instead of breaking the descriptor
            result["message"] = f"{type(error).__name__}: {error}"
            return result
        result["converged"] = bool(net.converged)
        base = float(net.sn_mva)
        voltage = {}
        for index, row in net.res_bus.iterrows():
            if math.isfinite(row["vm_pu"]):
                voltage[index] = float(row["vm_pu"])
                result["buses"][f"bus-{index}"] = {
                    "V": voltage[index], "thetaDeg": float(row["va_degree"]),
                    "Vbase": float(net.bus.vn_kv.at[index]) * 1e3}
        for table, (_, _, _, sign, _) in self.DEVICES.items():
            if table not in net or f"res_{table}" not in net:
                continue
            for index, row in net[f"res_{table}"].iterrows():
                if math.isfinite(row["p_mw"]):
                    q = float(row.get("q_mvar", 0.0))
                    result["components"][f"{table}-{index}".replace("_", "-")] = {
                        "P": sign * float(row["p_mw"]) / base, "Q": sign * q / base if math.isfinite(q) else 0.0}
        for table, (startColumn, stopColumn, ends) in {
            **{table: (item[2], item[3], item[4]) for table, item in self.BRANCHES.items()},
            "switch": ("bus", "element", ("from", "to")),
        }.items():
            if table not in net or f"res_{table}" not in net or f"p_{ends[0]}_mw" not in net[f"res_{table}"]:
                continue
            for index, row in net[f"res_{table}"].iterrows():
                P, Q, PTo, QTo = (float(row[f"{part}_{end}_{unit}"]) / base
                                  for end in ends for part, unit in (("p", "mw"), ("q", "mvar")))
                if not all(map(math.isfinite, (P, Q, PTo, QTo))) or (
                        table == "switch" and net.switch.at[index, "et"] != "b"):
                    continue
                # pandapower counts both ends into the branch; PTo/QTo leave it at the target.
                V = voltage.get(net[table].at[index, startColumn], 0.0)
                result["connections"][f"{table}-{index}"] = {
                    "P": P, "Q": Q, "PTo": -PTo, "QTo": -QTo,
                    "I": math.hypot(P, Q) / V if V else 0.0, "loss": P + PTo}
        if "trafo3w" in net and "res_trafo3w" in net:
            for index, row in net.res_trafo3w.iterrows():
                for side in ("hv", "mv", "lv"):
                    P, Q = float(row[f"p_{side}_mw"]) / base, float(row[f"q_{side}_mvar"]) / base
                    if math.isfinite(P) and math.isfinite(Q):
                        V = voltage.get(net.trafo3w.at[index, f"{side}_bus"], 0.0)
                        # Only the terminal side is known: the losses are not split by winding.
                        result["connections"][f"trafo3w-{index}-{side}"] = {
                            "P": P, "Q": Q, "PTo": None, "QTo": None,
                            "I": math.hypot(P, Q) / V if V else 0.0, "loss": None}
                if math.isfinite(row["vm_internal_pu"]):
                    result["buses"][f"trafo3w-{index}"] = {
                        "V": float(row["vm_internal_pu"]), "thetaDeg": float(row["va_internal_degree"])}
        return result


class Service:
    EXAMPLES = ("case9", "case14", "case39", "case118", "create_cigre_network_mv", "mv_oberrhein",
                "example_multivoltage")
    SKIPPED_DIRECTORIES = {"venv", "env", "node_modules", "__pycache__", "build", "dist", "site-packages", "codegen"}

    def __init__(self, stream: Any) -> None:
        self.stream = stream  # the protocol; print() of user code goes to stderr
        self.workspace: Path | None = None
        self.system: PandapowerSystem | None = None
        self.entries: dict[str, dict[str, Any]] = {}
        self.scan()

    def scan(self) -> dict[str, Any]:
        """Find the networks (examples and workspace) without running user code."""
        self.entries = {name: {"id": name, "label": name, "source": "builtin", "file": "", "line": 0}
                        for name in self.EXAMPLES}
        errors = []
        paths = [] if self.workspace is None else sorted(
            path for pattern in ("*.py", "*.json") for path in self.workspace.rglob(pattern))
        for path in paths:
            parts = path.relative_to(self.workspace).parts[:-1]
            if any(part in self.SKIPPED_DIRECTORIES or part.startswith(".") for part in parts):
                continue
            try:
                if path.suffix == ".json":
                    with path.open(encoding="utf-8") as file:
                        found = [(path.stem, 1)] if "pandapowerNet" in file.read(2000) else []
                else:
                    text = path.read_text(encoding="utf-8")
                    found = [
                        (node.name, node.lineno) for node in ast.parse(text, str(path)).body
                        if isinstance(node, ast.FunctionDef) and node.returns is not None
                        and ast.unparse(node.returns).strip("'\"").split(".")[-1] == "pandapowerNet"
                        and len(node.args.defaults) == len(node.args.posonlyargs) + len(node.args.args)
                        and None not in node.args.kw_defaults
                    ] if "pandapowerNet" in text else []
                for name, line in found:
                    if name in self.entries:
                        raise ValueError(f"network {name!r} already exists"
                                         + (f" in {self.entries[name]['file']}" if self.entries[name]["file"] else ""))
                    self.entries[name] = {"id": name, "label": name, "source": "workspace",
                                          "file": str(path), "line": line}
            except (OSError, ValueError, SyntaxError) as error:
                errors.append({"file": str(path), "line": getattr(error, "lineno", None) or 0,
                               "error": f"{type(error).__name__}: {error}"})
        return {"workspace": str(self.workspace) if self.workspace else None,
                "systems": list(self.entries.values()), "errors": errors}

    def load(self, name: str) -> PandapowerSystem:
        """Build the network ``name`` again from its file."""
        entry = self.entries.get(name)
        if entry is None:
            raise KeyError(f"unknown network: {name!r}")
        try:
            import pandapower
            import pandapower.networks
        except ImportError as error:
            raise RuntimeError(f"cannot import pandapower in {sys.executable} ({error}); "
                               "install it with: python -m pip install pandapower") from error
        started = perf_counter()
        path = Path(entry["file"])
        source = {"file": entry["file"], "line": entry["line"] or 1, "column": 1}
        if not entry["file"]:
            function = getattr(pandapower.networks, name)
            net = function()
            # The JSON file of an example in the pandapower package, or its code when it has none.
            data = next(Path(pandapower.networks.__file__).parent.rglob(f"{name}.json"), None)
            if data is not None:
                source["file"] = str(data)
            else:
                function = inspect.unwrap(function)
                source.update(file=inspect.getsourcefile(function) or "", line=function.__code__.co_firstlineno)
        elif path.suffix == ".json":
            net = pandapower.from_json(str(path))
        else:
            if str(self.workspace) not in sys.path:
                sys.path.insert(0, str(self.workspace))
            spec = importlib.util.spec_from_file_location(f"codesim_network_{path.stem}", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            net = getattr(module, name)()
        self.system = PandapowerSystem(
            name, net, source,
            self.workspace / "codegen" / f"{name}.codesim-layout" if self.workspace else None)
        print(f"[model] {name}: {len(net.bus)} bus(es) ({perf_counter() - started:.2f} s)", file=sys.stderr, flush=True)
        if self.system.undrawn:
            self.write({"type": "model.warnings", "requestId": None, "systemName": name, "warnings": [
                "elements not drawn: " + ", ".join(self.system.undrawn)]})
        return self.system

    def dispatch(self, method: str, params: dict[str, Any]) -> Any:
        if method == "getSystems":
            return list(self.entries)
        if method == "workspace.set":
            self.workspace = Path(params["path"]).resolve() if params.get("path") else None
            self.system = None
            return self.scan()
        if method == "workspace.get":
            return self.scan()
        if method == "model.reset":
            self.system = None
            return {"reset": True}
        if method == "simulation.stop":
            return {"stopped": True}
        if method == "layout.save":
            if self.system is None or self.system.layoutFile is None:
                raise RuntimeError("load a network and select a user systems folder before saving its layout")
            self.system.layoutFile.parent.mkdir(parents=True, exist_ok=True)
            self.system.layoutFile.write_text(json.dumps(params["layout"]), encoding="utf-8")
            return {"snapshotFile": str(self.system.layoutFile)}
        if method not in ("model.load", "powerFlow.run"):
            raise ValueError(f"{method} is not available for pandapower networks: they have no dynamic model")
        system = self.system
        if method == "model.load" or system is None or system.name != params["systemName"]:
            system = self.load(params["systemName"])
        if method == "powerFlow.run":
            started = perf_counter()
            result = system.runPowerFlow()
            print(f"[powerflow] {'converged' if result['converged'] else 'NOT CONVERGED ' + result['message']} "
                  f"({perf_counter() - started:.2f} s)", file=sys.stderr, flush=True)
        return {"systemName": system.name, "parameters": {}, "options": {}, "descriptor": system.getDescriptor(),
                "snapshotFile": str(system.layoutFile or ""), "compiled": False}

    def write(self, message: dict[str, Any]) -> None:
        # NumPy scalars are written as Python values.
        text = json.dumps(message, ensure_ascii=False, default=lambda value: (
            value.item() if hasattr(value, "item") else str(value)))
        # JSON has no NaN or infinity (an unlimited rating, for example).
        if "NaN" in text or "Infinity" in text:
            text = json.dumps(json.loads(text, parse_constant=lambda name: None), ensure_ascii=False)
        self.stream.write(text + "\n")
        self.stream.flush()

    def serve(self) -> None:
        for line in sys.stdin:
            requestId = None
            try:
                request = json.loads(line)
                requestId = request.get("id")
                if request["method"] == "server.shutdown":
                    self.write({"id": requestId, "ok": True, "result": {"shutdown": True}})
                    return
                self.write({"id": requestId, "ok": True,
                            "result": self.dispatch(request["method"], request.get("params", {}))})
            except Exception as error:
                traceback.print_exc(file=sys.stderr)
                self.write({"id": requestId, "ok": False, "error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    for standard in (sys.stdin, sys.stdout, sys.stderr):
        standard.reconfigure(encoding="utf-8")
    protocol, sys.stdout = sys.stdout, sys.stderr
    Service(protocol).serve()
