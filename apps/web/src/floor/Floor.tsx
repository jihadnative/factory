import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Edges, Html, Line, OrbitControls, OrthographicCamera } from "@react-three/drei";
import { useEffect, useMemo, useRef } from "react";
import type { Mesh, OrthographicCamera as OCam } from "three";
import type { FactorySnapshot, Floor as FloorState, FloorFactory, MachineSpec } from "@factory/kernel";

/**
 * The floor. Everything here is a projection of ledger-derived state:
 * a machine stands on a station only while a job is queued or running there,
 * it moves only while running, and the warehouse holds one block per shipped
 * artifact. Nothing animates while the factory is idle.
 */

export const PALETTE = {
  bg: "#0b0b0a",
  plate: "#151513",
  station: "#3d3d38",
  stationTop: "#5a5952",
  ivory: "#ece8dc",
  moss: "#8fd4ac",
  amber: "#d6a64f",
  lanes: ["#7fbf9a", "#d6a64f", "#6f8fd8", "#b58ad6", "#c97a6b"],
};

const STATION_GAP = 1.5;
const LANE_GAP = 1.4;
const FACTORY_GAP = 2.4;
const WAREHOUSE_COLS = 4;

interface Layout {
  factory: FloorFactory;
  snapshot: FactorySnapshot;
  z0: number;
  depth: number;
  length: number;
}

function layout(floor: FloorState, snapshots: FactorySnapshot[]): { items: Layout[]; span: [number, number]; center: [number, number, number] } {
  const items: Layout[] = [];
  let z = 0;
  let maxLen = 0;
  for (const f of floor.factories) {
    const snapshot = snapshots.find((s) => s.spec.id === f.id);
    if (!snapshot) continue;
    const longest = Math.max(...f.lines.map((l) => l.stations.length), 1);
    const length = longest * STATION_GAP + 1;
    const depth = Math.max(f.lines.length * LANE_GAP, WAREHOUSE_COLS * 0.5 + 0.6);
    items.push({ factory: f, snapshot, z0: z, depth, length });
    maxLen = Math.max(maxLen, length + 3.5);
    z += depth + FACTORY_GAP;
  }
  const totalZ = Math.max(z - FACTORY_GAP, 1);
  return { items, span: [maxLen, totalZ], center: [maxLen / 2 - 1, 0, totalZ / 2 - 0.5] };
}

export function FloorView(props: {
  floor: FloorState;
  snapshots: FactorySnapshot[];
  selected?: string;
  onSelect: (factoryId: string) => void;
  now: number;
}) {
  const { items, span, center } = useMemo(() => layout(props.floor, props.snapshots), [props.floor, props.snapshots]);
  return (
    <Canvas dpr={[1, 2]} gl={{ antialias: true, alpha: true }} style={{ touchAction: "none" }}>
      <OrthographicCamera makeDefault position={[center[0] + 20, 18, center[2] + 20]} near={0.1} far={200} />
      <Fit center={center} span={span} />
      <ambientLight intensity={0.85} />
      <directionalLight position={[-6, 14, 4]} intensity={1.6} />
      <directionalLight position={[8, 6, 12]} intensity={0.35} />
      {items.map((it) => (
        <FactoryBlock key={it.factory.id} item={it} selected={props.selected === it.factory.id} onSelect={props.onSelect} />
      ))}
    </Canvas>
  );
}

function Fit({ center, span }: { center: [number, number, number]; span: [number, number] }) {
  const { camera, size } = useThree();
  const controls = useRef<any>(null);
  useEffect(() => {
    const cam = camera as OCam;
    // Isometric footprint of an L×Z plate: width ≈ (L+Z)·0.71, height ≈ (L+Z)·0.41 + depth.
    const diag = span[0] + span[1];
    cam.zoom = Math.min(size.width / (diag * 0.74), size.height / (diag * 0.46 + 1.5));
    cam.updateProjectionMatrix();
    controls.current?.target.set(...center);
    controls.current?.update();
  }, [camera, size.width, size.height, span, center]);
  return (
    <OrbitControls
      ref={controls}
      makeDefault
      enableDamping
      dampingFactor={0.12}
      minPolarAngle={0.55}
      maxPolarAngle={1.1}
      minZoom={8}
      maxZoom={160}
      screenSpacePanning
    />
  );
}

function Label({ position, children, tone = "dim" }: { position: [number, number, number]; children: React.ReactNode; tone?: "dim" | "bright" | "badge" | "amber" }) {
  return (
    <Html position={position} center zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
      <span className={`floor-label floor-label--${tone}`}>{children}</span>
    </Html>
  );
}

function FactoryBlock({ item, selected, onSelect }: { item: Layout; selected: boolean; onSelect: (id: string) => void }) {
  const { factory: f, snapshot, z0, depth, length } = item;
  const machines = new Map(snapshot.spec.machines.map((m) => [m.id, m]));
  const plateLen = length + 3.6;
  return (
    <group position={[0, 0, z0]}>
      <mesh
        position={[plateLen / 2 - 1, -0.06, depth / 2 - 0.5]}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(f.id);
        }}
      >
        <boxGeometry args={[plateLen, 0.06, depth + 0.6]} />
        <meshStandardMaterial color={selected ? "#1d1d1a" : PALETTE.plate} />
      </mesh>
      <Line
        points={rect(-1, -0.8, plateLen - 1, depth - 0.2)}
        color={selected ? "#55554e" : "#2c2c29"}
        lineWidth={1}
        dashed={!selected}
        dashSize={0.18}
        gapSize={0.12}
      />
      <Label position={[plateLen / 2 - 1, 0.1, depth + 0.15]} tone={selected ? "bright" : "dim"}>
        {f.name}
      </Label>

      {f.lines.map((line, li) => {
        const color = PALETTE.lanes[li % PALETTE.lanes.length]!;
        const z = li * LANE_GAP;
        const laneEnd = line.stations.length * STATION_GAP - 0.4;
        return (
          <group key={line.id} position={[0, 0, z]}>
            <Line points={rect(-0.6, -0.5, laneEnd, 0.5)} color={color} lineWidth={1.2} transparent opacity={line.active ? 0.95 : 0.35} />
            <Label position={[-1.15, 0.05, 0]}>{line.name}</Label>
            {line.stations.map((st, si) => {
              const x = si * STATION_GAP;
              const jobs = f.jobs.filter((j) => j.stationId === st.id && f.orders[j.orderId]?.lineId === line.id);
              const waiting = f.decisions.filter((d) => d.stationId === st.id && f.orders[d.orderId]?.lineId === line.id).length;
              const running = jobs.find((j) => j.state === "running");
              const m = st.machineId ? machines.get(st.machineId) : undefined;
              return (
                <group key={st.id} position={[x, 0, 0]}>
                  <StationShape type={st.type} waiting={waiting > 0} />
                  {jobs.length > 0 && m && <MachineBody machine={m} running={Boolean(running)} />}
                  {jobs.length > 0 && (
                    <Label position={[0, 1.05, 0]} tone="badge">
                      {jobs.length}
                    </Label>
                  )}
                  {waiting > 0 && (
                    <Label position={[0, 0.75, 0]} tone="amber">
                      {waiting}
                    </Label>
                  )}
                </group>
              );
            })}
          </group>
        );
      })}

      <Warehouse x={length + 0.6} depth={depth} shipped={f.shipped} accepted={f.accepted} />
    </group>
  );
}

function rect(x0: number, z0: number, x1: number, z1: number): [number, number, number][] {
  return [
    [x0, 0.001, z0],
    [x1, 0.001, z0],
    [x1, 0.001, z1],
    [x0, 0.001, z1],
    [x0, 0.001, z0],
  ];
}

function StationShape({ type, waiting }: { type: string; waiting: boolean }) {
  const mat = <meshStandardMaterial color={PALETTE.station} />;
  switch (type) {
    case "machine":
      return (
        <mesh position={[0, 0.06, 0]}>
          <boxGeometry args={[0.9, 0.16, 0.9]} />
          {mat}
          <Edges color="#0b0b0a" />
        </mesh>
      );
    case "gate":
      return (
        <group>
          {[-0.3, 0.3].map((z) => (
            <mesh key={z} position={[0, 0.3, z]}>
              <boxGeometry args={[0.1, 0.6, 0.1]} />
              <meshStandardMaterial color={PALETTE.stationTop} />
            </mesh>
          ))}
          <mesh position={[0, 0.62, 0]}>
            <boxGeometry args={[0.1, 0.06, 0.7]} />
            <meshStandardMaterial color={PALETTE.stationTop} />
          </mesh>
        </group>
      );
    case "human":
      return (
        <mesh position={[0, 0.05, 0]}>
          <cylinderGeometry args={[0.32, 0.32, 0.1, 24]} />
          <meshStandardMaterial color={waiting ? PALETTE.amber : PALETTE.station} />
        </mesh>
      );
    case "parallel":
    case "router":
      return (
        <mesh position={[0, 0.08, 0]} rotation={[0, Math.PI / 4, 0]}>
          <boxGeometry args={[0.42, 0.16, 0.42]} />
          {mat}
          <Edges color="#0b0b0a" />
        </mesh>
      );
    case "wait":
      return (
        <mesh position={[0, 0.15, 0]}>
          <cylinderGeometry args={[0.12, 0.2, 0.3, 12]} />
          {mat}
        </mesh>
      );
    case "ship":
      return (
        <mesh position={[0, 0.06, 0]} rotation={[0, 0, -Math.PI / 2]}>
          <coneGeometry args={[0.25, 0.5, 3]} />
          <meshStandardMaterial color={PALETTE.stationTop} />
        </mesh>
      );
    default:
      return (
        <mesh position={[0, 0.02, 0]}>
          <boxGeometry args={[0.5, 0.04, 0.5]} />
          {mat}
        </mesh>
      );
  }
}

function MachineBody({ machine, running }: { machine: MachineSpec; running: boolean }) {
  const ref = useRef<Mesh>(null);
  const seed = useMemo(() => Math.random() * Math.PI * 2, []);
  useFrame(({ clock }) => {
    if (!ref.current) return;
    // Motion only while a job is actually running.
    ref.current.position.y = running ? 0.42 + Math.sin(clock.elapsedTime * 3 + seed) * 0.04 : 0.38;
    if (running && machine.form === "scout") ref.current.rotation.y += 0.01;
  });
  const color = machine.color;
  const geometry = (() => {
    switch (machine.form) {
      case "scout":
        return <coneGeometry args={[0.4, 0.62, 4]} />;
      case "lens":
        return <cylinderGeometry args={[0.26, 0.26, 0.42, 20]} />;
      case "loom":
        return <boxGeometry args={[0.62, 0.36, 0.42]} />;
      case "crane":
        return <boxGeometry args={[0.24, 0.6, 0.24]} />;
      case "kiln":
        return <cylinderGeometry args={[0.18, 0.32, 0.46, 6]} />;
      default:
        return <boxGeometry args={[0.56, 0.5, 0.56]} />;
    }
  })();
  return (
    <mesh ref={ref} position={[0, 0.38, 0]}>
      {geometry}
      <meshStandardMaterial color={color} transparent={!running} opacity={running ? 1 : 0.35} />
      <Edges color="#0b0b0a" />
    </mesh>
  );
}

/** One block per shipped artifact; accepted work turns moss. */
function Warehouse({ x, depth, shipped, accepted }: { x: number; depth: number; shipped: number; accepted: number }) {
  const shown = Math.min(shipped, 96);
  const blocks = Array.from({ length: shown }, (_, i) => {
    const layer = Math.floor(i / (WAREHOUSE_COLS * WAREHOUSE_COLS));
    const within = i % (WAREHOUSE_COLS * WAREHOUSE_COLS);
    return { x: within % WAREHOUSE_COLS, z: Math.floor(within / WAREHOUSE_COLS), y: layer, accepted: i < accepted };
  });
  const S = 0.5;
  const z0 = Math.max(0, (depth - WAREHOUSE_COLS * S) / 2) - 0.3;
  const top = (Math.floor(Math.max(shown - 1, 0) / (WAREHOUSE_COLS * WAREHOUSE_COLS)) + 1) * S * 0.7;
  return (
    <group position={[x, 0, z0]}>
      <Line points={rect(-0.3, -0.3, WAREHOUSE_COLS * S - 0.2, WAREHOUSE_COLS * S - 0.2)} color="#3a3a36" lineWidth={1} dashed dashSize={0.1} gapSize={0.08} />
      {blocks.map((b, i) => (
        <mesh key={i} position={[b.x * S, 0.18 + b.y * S * 0.7, b.z * S]}>
          <boxGeometry args={[S * 0.92, S * 0.66, S * 0.92]} />
          <meshStandardMaterial color={b.accepted ? PALETTE.moss : PALETTE.ivory} />
          <Edges color="#0b0b0a" />
        </mesh>
      ))}
      {shipped > 0 && (
        <Label position={[(WAREHOUSE_COLS * S) / 2 - 0.25, top + 0.85, (WAREHOUSE_COLS * S) / 2 - 0.25]} tone="badge">
          {shipped}
        </Label>
      )}
    </group>
  );
}
