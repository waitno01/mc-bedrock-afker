// Full classic humanoid geometry (geometry.humanoid.custom + geometry.humanoid.customSlim).
// Sourced from Geyser's default `bedrock/geometries/geo.json` (MIT).
//
// Real Bedrock clients that upload a custom 64x64 PNG send the *full* geometry JSON
// in the user-chain JWT's SkinGeometryData field (base64-encoded). Sending an empty
// string and relying solely on the resource_patch -> built-in geometry name works on
// vanilla Bedrock Dedicated Server but FAILS on Geyser/Floodgate (DonutSMP, NethergamesMP,
// CubeCraft, etc.) because Floodgate's skin uploader uses geometryData to convert the
// Bedrock skin into a Java texture. With empty geometryData, Floodgate cannot produce a
// valid Java texture and falls back to the player's XBL persona/preset skin.

const GEOMETRY_JSON = {
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: {
        identifier: 'geometry.humanoid.custom',
        texture_height: 64,
        texture_width: 64,
        visible_bounds_height: 2,
        visible_bounds_offset: [0, 1, 0],
        visible_bounds_width: 1,
      },
      bones: [
        { name: 'root', pivot: [0.0, 0.0, 0.0] },
        { name: 'waist', parent: 'root', pivot: [0.0, 12.0, 0.0] },
        { name: 'body', parent: 'waist', pivot: [0.0, 24.0, 0.0], cubes: [{ origin: [-4.0, 12.0, -2.0], size: [8, 12, 4], uv: [16, 16] }] },
        { name: 'head', parent: 'body', pivot: [0.0, 24.0, 0.0], cubes: [{ origin: [-4.0, 24.0, -4.0], size: [8, 8, 8], uv: [0, 0] }] },
        { name: 'hat', parent: 'head', pivot: [0.0, 24.0, 0.0], cubes: [{ inflate: 0.5, origin: [-4.0, 24.0, -4.0], size: [8, 8, 8], uv: [32, 0] }] },
        { name: 'cape', parent: 'body', pivot: [0.0, 24, 3.0] },
        { name: 'leftArm', parent: 'body', pivot: [5.0, 22.0, 0.0], cubes: [{ origin: [4.0, 12.0, -2.0], size: [4, 12, 4], uv: [32, 48] }] },
        { name: 'leftSleeve', parent: 'leftArm', pivot: [5.0, 22.0, 0.0], cubes: [{ inflate: 0.25, origin: [4.0, 12.0, -2.0], size: [4, 12, 4], uv: [48, 48] }] },
        { name: 'leftItem', parent: 'leftArm', pivot: [6.0, 15.0, 1.0] },
        { name: 'rightArm', parent: 'body', pivot: [-5.0, 22.0, 0.0], cubes: [{ origin: [-8.0, 12.0, -2.0], size: [4, 12, 4], uv: [40, 16] }] },
        { name: 'rightSleeve', parent: 'rightArm', pivot: [-5.0, 22.0, 0.0], cubes: [{ inflate: 0.25, origin: [-8.0, 12.0, -2.0], size: [4, 12, 4], uv: [40, 32] }] },
        { name: 'rightItem', parent: 'rightArm', pivot: [-6, 15, 1], locators: { lead_hold: [-6, 15, 1] } },
        { name: 'leftLeg', parent: 'root', pivot: [1.9, 12.0, 0.0], cubes: [{ origin: [-0.1, 0.0, -2.0], size: [4, 12, 4], uv: [16, 48] }] },
        { name: 'leftPants', parent: 'leftLeg', pivot: [1.9, 12.0, 0.0], cubes: [{ inflate: 0.25, origin: [-0.1, 0.0, -2.0], size: [4, 12, 4], uv: [0, 48] }] },
        { name: 'rightLeg', parent: 'root', pivot: [-1.9, 12.0, 0.0], cubes: [{ origin: [-3.9, 0.0, -2.0], size: [4, 12, 4], uv: [0, 16] }] },
        { name: 'rightPants', parent: 'rightLeg', pivot: [-1.9, 12.0, 0.0], cubes: [{ inflate: 0.25, origin: [-3.9, 0.0, -2.0], size: [4, 12, 4], uv: [0, 32] }] },
        { name: 'jacket', parent: 'body', pivot: [0.0, 24.0, 0.0], cubes: [{ inflate: 0.25, origin: [-4.0, 12.0, -2.0], size: [8, 12, 4], uv: [16, 32] }] },
      ],
    },
    {
      description: {
        identifier: 'geometry.humanoid.customSlim',
        texture_height: 64,
        texture_width: 64,
        visible_bounds_height: 2,
        visible_bounds_offset: [0, 1, 0],
        visible_bounds_width: 1,
      },
      bones: [
        { name: 'root', pivot: [0.0, 0.0, 0.0] },
        { name: 'waist', parent: 'root', pivot: [0.0, 12.0, 0.0] },
        { name: 'body', parent: 'waist', pivot: [0.0, 24.0, 0.0], cubes: [{ origin: [-4.0, 12.0, -2.0], size: [8, 12, 4], uv: [16, 16] }] },
        { name: 'head', parent: 'body', pivot: [0.0, 24.0, 0.0], cubes: [{ origin: [-4.0, 24.0, -4.0], size: [8, 8, 8], uv: [0, 0] }] },
        { name: 'hat', parent: 'head', pivot: [0.0, 24.0, 0.0], cubes: [{ inflate: 0.5, origin: [-4.0, 24.0, -4.0], size: [8, 8, 8], uv: [32, 0] }] },
        { name: 'rightLeg', parent: 'root', pivot: [-1.9, 12.0, 0.0], cubes: [{ origin: [-3.9, 0.0, -2.0], size: [4, 12, 4], uv: [0, 16] }] },
        { name: 'rightPants', parent: 'rightLeg', pivot: [-1.9, 12.0, 0.0], cubes: [{ inflate: 0.25, origin: [-3.9, 0.0, -2.0], size: [4, 12, 4], uv: [0, 32] }] },
        { name: 'leftLeg', parent: 'root', pivot: [1.9, 12.0, 0.0], cubes: [{ origin: [-0.1, 0.0, -2.0], size: [4, 12, 4], uv: [16, 48] }] },
        { name: 'leftPants', parent: 'leftLeg', pivot: [1.9, 12.0, 0.0], cubes: [{ inflate: 0.25, origin: [-0.1, 0.0, -2.0], size: [4, 12, 4], uv: [0, 48] }] },
        { name: 'leftArm', parent: 'body', pivot: [5.0, 21.5, 0.0], cubes: [{ origin: [4.0, 11.5, -2.0], size: [3, 12, 4], uv: [32, 48] }] },
        { name: 'leftSleeve', parent: 'leftArm', pivot: [5.0, 21.5, 0.0], cubes: [{ inflate: 0.25, origin: [4.0, 11.5, -2.0], size: [3, 12, 4], uv: [48, 48] }] },
        { name: 'leftItem', parent: 'leftArm', pivot: [6, 14.5, 1] },
        { name: 'rightArm', parent: 'body', pivot: [-5.0, 21.5, 0.0], cubes: [{ origin: [-7.0, 11.5, -2.0], size: [3, 12, 4], uv: [40, 16] }] },
        { name: 'rightSleeve', parent: 'rightArm', pivot: [-5.0, 21.5, 0.0], cubes: [{ inflate: 0.25, origin: [-7.0, 11.5, -2.0], size: [3, 12, 4], uv: [40, 32] }] },
        { name: 'rightItem', parent: 'rightArm', pivot: [-6, 14.5, 1], locators: { lead_hold: [-6, 14.5, 1] } },
        { name: 'jacket', parent: 'body', pivot: [0.0, 24.0, 0.0], cubes: [{ inflate: 0.25, origin: [-4.0, 12.0, -2.0], size: [8, 12, 4], uv: [16, 32] }] },
        { name: 'cape', parent: 'body', pivot: [0.0, 24, -3.0] },
      ],
    },
  ],
};

const FULL_GEOMETRY_JSON_STR = JSON.stringify(GEOMETRY_JSON);
const FULL_GEOMETRY_B64 = Buffer.from(FULL_GEOMETRY_JSON_STR, 'utf8').toString('base64');

module.exports = {
  GEOMETRY_JSON,
  FULL_GEOMETRY_JSON_STR,
  FULL_GEOMETRY_B64,
};
