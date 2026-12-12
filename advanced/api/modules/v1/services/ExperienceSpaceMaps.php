<?php

namespace api\modules\v1\services;

use api\modules\v1\models\Space;
use yii\db\Query;
use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaceMaps
{
    /**
     * The editor may prepare more regions than it uses. Only active regions go to the player.
     * Their scan IDs are independent of both the experience ID and the Immersal map ID.
     */
    public static function referenced(array $maps, array $points, bool $requireCalibration): array
    {
        $regions = array_column($maps, null, 'regionId');
        $used = [];
        $byVerse = [];
        foreach ($points as $point) {
            $trigger = $point['trigger'];
            if ($trigger['type'] !== 'slam') {
                continue;
            }
            $region = $regions[$trigger['regionId']] ?? null;
            if (!$region && !$requireCalibration) {
                continue;
            }
            if (!$region || !in_array($trigger['pointId'], array_column($region['anchors'], 'pointId'), true)) {
                throw new UnprocessableEntityHttpException('点位「' . $point['name'] . '」缺少匹配的 SLAM 地图或标定点。');
            }
            $used[$region['regionId']] = $region;
            $byVerse[$point['verseId']][] = $region['slamSpaceId'];
        }

        if ($byVerse) {
            // Read all bindings, including conflicts hidden by the owner's plugin listing.
            // Do not disclose the other scan's identity or change the original binding.
            $bindings = (new Query())->from('{{%verse_space}}')
                ->select(['verse_id', 'space_id'])->where(['verse_id' => array_keys($byVerse)])->all();
            foreach ($bindings as $binding) {
                foreach ($byVerse[$binding['verse_id']] as $expected) {
                    if ($expected !== (int) $binding['space_id']) {
                        throw new UnprocessableEntityHttpException('所选场景已绑定其他 SLAM 扫描包。');
                    }
                }
            }
        }
        return array_values($used);
    }

    /** Pin the original mesh and localization file at authoring, publication and device read time. */
    public static function assetHashes(int $owner, array $maps, array $previous = []): array
    {
        if (!$maps) {
            return [];
        }
        $assets = (new Query())
            ->select([
                's.id', 's.mesh_id', 's.file_id', 's.data', 'meshHash' => 'mesh.md5', 'mapHash' => 'map.md5',
            ])
            ->from(['s' => Space::tableName()])
            ->innerJoin(['mesh' => '{{%file}}'], 'mesh.id = s.mesh_id')
            ->innerJoin(['map' => '{{%file}}'], 'map.id = s.file_id')
            ->where(['s.user_id' => $owner, 's.id' => array_column($maps, 'slamSpaceId')])
            ->indexBy('id')->all();
        $hashes = [];
        foreach ($maps as $map) {
            $id = $map['slamSpaceId'];
            $row = $assets[$id] ?? null;
            // Query bypasses ActiveRecord's MySQL JSON decoding. The original Space writer
            // can store a JSON string containing the plugin metadata instead of an object.
            $raw = $row['data'] ?? null;
            $data = Space::compactData(is_string($raw) ? json_decode($raw, true) : $raw);
            if (!$row || ($data['provider'] ?? null) !== 'immersal') {
                throw new UnprocessableEntityHttpException('区域「' . $map['regionId'] . '」需要有权读取的 Immersal 模型和定位包。');
            }
            $hashes[$id] = hash('sha256', json_encode([
                (int) $row['mesh_id'], $row['meshHash'], (int) $row['file_id'], $row['mapHash'], $data['zipMd5'] ?? '',
            ], JSON_THROW_ON_ERROR));
            if (isset($previous[$id]) && $hashes[$id] !== $previous[$id]) {
                throw new UnprocessableEntityHttpException('扫描资产已变更，请移除旧标定并保存后重新关联。');
            }
        }
        return $hashes;
    }
}
