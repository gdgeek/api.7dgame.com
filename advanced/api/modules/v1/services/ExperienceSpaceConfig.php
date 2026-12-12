<?php

namespace api\modules\v1\services;

use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaceConfig
{
    public const VERSION = 1;
    public const MAX_POINTS = 100;

    public static function normalize(array $input): array
    {
        $name = self::text($input['name'] ?? null, '空间名称');
        $points = $input['points'] ?? null;
        if (!is_array($points) || !array_is_list($points) || $points === [] || count($points) > self::MAX_POINTS) {
            throw new UnprocessableEntityHttpException('空间必须包含 1 至 ' . self::MAX_POINTS . ' 个点位。');
        }

        $ids = [];
        $triggers = [];
        $normalized = [];
        foreach ($points as $index => $point) {
            $label = '第 ' . ($index + 1) . ' 个点位';
            $point = self::point($point, $label);
            if (isset($ids[$point['id']])) {
                throw new UnprocessableEntityHttpException("$label 的 ID 已被使用。");
            }

            foreach (self::triggerKeys($point['trigger']) as $key) {
                if (isset($triggers[$key])) {
                    throw new UnprocessableEntityHttpException("$label 的触发条件与其他点位重复。");
                }
                $triggers[$key] = true;
            }

            $ids[$point['id']] = true;
            $normalized[] = $point;
        }

        return ['name' => $name, 'points' => $normalized];
    }

    private static function point(mixed $point, string $label): array
    {
        if (!is_array($point)) {
            throw new UnprocessableEntityHttpException("$label 的格式无效。");
        }
        $id = $point['id'] ?? null;
        if (!is_string($id) || !preg_match('/\A[A-Za-z0-9_.-]{1,64}\z/', $id)) {
            throw new UnprocessableEntityHttpException("$label 的 ID 必须使用 1 至 64 个英文字母、数字或 ._-。");
        }
        $verseId = $point['verseId'] ?? null;
        if (!is_int($verseId) || $verseId <= 0 || $verseId > 2147483647) {
            throw new UnprocessableEntityHttpException("$label 必须选择一个已发布场景。");
        }
        $placement = $point['placement'] ?? null;
        if (!is_array($placement)) {
            throw new UnprocessableEntityHttpException("$label 缺少摆放偏移。");
        }

        return [
            'id' => $id,
            'name' => self::text($point['name'] ?? null, "$label 的名称"),
            'verseId' => $verseId,
            'trigger' => self::trigger($point['trigger'] ?? null, $label),
            'placement' => [
                'position' => self::vector($placement['position'] ?? null, "$label 的位置"),
                'eulerAngles' => self::vector($placement['eulerAngles'] ?? null, "$label 的旋转"),
            ],
            'exit' => self::exit($point['exit'] ?? null, $label),
        ];
    }

    private static function trigger(mixed $trigger, string $label): array
    {
        $trigger = is_array($trigger) ? $trigger : [];
        return match ($trigger['type'] ?? null) {
            'slam' => [
                'type' => 'slam',
                'regionId' => self::text($trigger['regionId'] ?? null, "$label 的 SLAM 区域 ID"),
                'pointId' => self::text($trigger['pointId'] ?? null, "$label 的 SLAM 点位 ID"),
            ],
            'image' => [
                'type' => 'image',
                'imageName' => self::text($trigger['imageName'] ?? null, "$label 的识别图名称"),
            ],
            'voice' => self::voice($trigger, $label),
            default => throw new UnprocessableEntityHttpException("$label 必须配置 SLAM、图片或语音触发条件。"),
        };
    }

    private static function voice(array $trigger, string $label): array
    {
        $phrase = self::text($trigger['phrase'] ?? null, "$label 的语音口令", 64);
        $rawPinyin = $trigger['pinyin'] ?? null;
        $pinyin = is_string($rawPinyin) && strlen($rawPinyin) <= 320
            ? strtolower(preg_replace('/\s+/', ' ', trim($rawPinyin)))
            : '';
        if (!preg_match('/\A\p{Han}+\z/u', $phrase)
            || strlen($pinyin) > 160
            || !preg_match('/\A[a-z]+(?: [a-z]+)*\z/', $pinyin)) {
            throw new UnprocessableEntityHttpException("$label 的语音触发需要全中文口令和不带声调的拼音。");
        }
        return ['type' => 'voice', 'phrase' => $phrase, 'pinyin' => $pinyin];
    }

    private static function triggerKeys(array $trigger): array
    {
        if ($trigger['type'] === 'voice') {
            return ['voice:phrase:' . $trigger['phrase'], 'voice:pinyin:' . $trigger['pinyin']];
        }
        return [json_encode($trigger, JSON_THROW_ON_ERROR)];
    }

    private static function exit(mixed $exit, string $label): array
    {
        $exit = is_array($exit) ? $exit : [];
        if (($exit['type'] ?? null) === 'next-trigger') {
            return ['type' => 'next-trigger'];
        }
        if (($exit['type'] ?? null) !== 'leave-area') {
            throw new UnprocessableEntityHttpException("$label 必须选择退出条件。");
        }

        $center = self::vector($exit['center'] ?? null, "$label 的活动范围中心");
        $size = self::vector($exit['size'] ?? null, "$label 的活动范围尺寸");
        $delay = $exit['delaySeconds'] ?? null;
        if (min($size) <= 0 || !self::isUnityNumber($delay) || $delay < 0 || $delay > 600) {
            throw new UnprocessableEntityHttpException("$label 的活动范围尺寸必须大于 0，离开延时必须在 0 至 600 秒之间。");
        }
        return ['type' => 'leave-area', 'center' => $center, 'size' => $size, 'delaySeconds' => $delay];
    }

    private static function vector(mixed $value, string $field): array
    {
        if (!is_array($value) || !array_is_list($value) || count($value) !== 3) {
            throw new UnprocessableEntityHttpException("$field 必须有三个数值。");
        }
        foreach ($value as $axis) {
            if (!self::isUnityNumber($axis)) {
                throw new UnprocessableEntityHttpException("$field 必须有三个有效数值。");
            }
        }
        return $value;
    }

    private static function isUnityNumber(mixed $value): bool
    {
        return (is_int($value) || is_float($value)) && is_finite($value) && abs($value) <= 3.402823466e38;
    }

    private static function text(mixed $value, string $field, int $limit = 120): string
    {
        $value = is_string($value) ? trim($value) : '';
        if ($value === '' || !mb_check_encoding($value, 'UTF-8') || mb_strlen($value, 'UTF-8') > $limit
            || preg_match('/[\p{Cc}\p{Zl}\p{Zp}]/u', $value)) {
            throw new UnprocessableEntityHttpException("$field 必须包含 1 至 $limit 个字符。");
        }
        return $value;
    }
}
