<?php

namespace api\modules\v1\exceptions;

use yii\web\UnprocessableEntityHttpException;

/** Throw inside the publication transaction so a prompt can never commit a write receipt. */
final class ResourceInfoConfirmationRequiredException extends UnprocessableEntityHttpException
{
    public function __construct(
        public readonly string $confirmationKey,
        public readonly array $warnings,
    ) {
        $items = array_map(static fn (array $warning): string =>
            "素材 #{$warning['resourceId']}（实体 #{$warning['entityId']}）", $warnings);
        parent::__construct(implode('、', $items) . ' 缺少有效的初始化信息，可能影响运行效果。是否继续发布？');
    }
}
