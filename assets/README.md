# Modelos 3D

Tudo aqui é CC0 (domínio público) ou feito por nós.

- `chars/ct.glb`: "SwatBreacher", Gobkit Free Character Pack Vol.23 (CC0), https://gobkit.com/api/free
- `chars/tr.glb`: "Rifleman", Gobkit Free Character Pack Vol.4 (CC0)
- `guns/ct-rifle.glb`: "AssaultRifle2_1", Ultimate Gun Pack de Quaternius (CC0), https://quaternius.com/packs/ultimategun.html, arma em 1.ª pessoa dos CT
- `guns/tr-rifle.glb`: "AssaultRifle_1", Ultimate Gun Pack de Quaternius (CC0), arma em 1.ª pessoa dos TR
- `props/*.glb`: pacote "Tactical Shooter Hill Town" de 3dassets.dev (CC0 1.0), https://3dassets.dev/packs/tactical-shooter-hill-town
  - `sandbags.glb` (Sandbag Wall, simplificado para 40 % dos triângulos), `crates.glb` (Timber Crate Stack, simplificado para 35 %), `drum.glb` (Steel Oil Drum), `stall.glb` (Market Awning Stall), `jersey.glb` (Concrete Jersey Barrier)

Notas: os GLB da Gobkit trazem uma esfera auxiliar ("Icosphere") que o jogo esconde, e a animação mexe na escala do esqueleto (0,01), por isso o tamanho é medido com a pose "Idle" aplicada.

Armas: os ficheiros originais vêm com EXT_meshopt_compression; foram descomprimidos (`@gltf-transform/cli copy`) porque o three 0.147 do jogo não traz o MeshoptDecoder. No ficheiro o cano aponta para +x.
