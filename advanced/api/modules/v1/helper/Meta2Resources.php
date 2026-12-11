<?php

namespace api\modules\v1\helper;

class Meta2Resources
{
    private const LEGACY_FIELDS = [
        'polygen' => 'polygen',
        'voxel' => 'voxel',
        'picture' => 'picture',
        'video' => 'video',
        'sound' => 'sound',
    ];

    public static function Handle(mixed $data): array
    {
        return array_keys(self::countReferences($data));
    }

    public static function countReferences(mixed $data): array
    {
        if (is_string($data)) {
            $data = json_decode($data, true);
        }
        if (!is_array($data)) {
            return [];
        }

        $counts = [];
        self::countNode($data, $counts);
        $addons = $data['children']['addons'] ?? null;
        foreach (is_array($addons) ? $addons : [] as $addon) {
            if (!is_array($addon)) {
                continue;
            }
            $resource = $addon['parameters']['resource'] ?? null;
            if (empty($resource) && ($addon['type'] ?? null) === 'ImageTarget') {
                $resource = $addon['parameters']['picture'] ?? null;
            }
            self::countResource($resource, $counts);
        }
        return $counts;
    }

    private static function countNode(array $node, array &$counts): void
    {
        if (!is_string($node['type'] ?? null)) {
            return;
        }
        $legacyField = self::LEGACY_FIELDS[strtolower($node['type'])] ?? null;
        $resource = $node['parameters']['resource'] ?? ($legacyField === null ? null : ($node['parameters'][$legacyField] ?? null));
        self::countResource($resource, $counts);

        $entities = $node['children']['entities'] ?? null;
        foreach (is_array($entities) ? $entities : [] as $entity) {
            if (is_array($entity)) {
                self::countNode($entity, $counts);
            }
        }
    }

    private static function countResource(mixed $resource, array &$counts): void
    {
        if (!is_int($resource) && !is_string($resource)) {
            return;
        }
        $id = filter_var($resource, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
        if ($id !== false) {
            $counts[$id] = ($counts[$id] ?? 0) + 1;
        }
    }
}
