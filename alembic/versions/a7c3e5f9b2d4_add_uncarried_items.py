"""Record what was not carried, and why

Revision ID: a7c3e5f9b2d4
Revises: f6b2d4e8a1c3
Create Date: 2026-11-30

Items dropped by the title checks or the repeated-headline guard left no
trace, and stored stories that were archived or rejected did not say why.
uncarried_items holds the first kind; articles.status_reason the second.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a7c3e5f9b2d4'
down_revision: Union[str, Sequence[str], None] = 'f6b2d4e8a1c3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('articles', sa.Column('status_reason', sa.Text(), nullable=True))
    op.create_table(
        'uncarried_items',
        sa.Column('id', sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column('url', sa.String(), nullable=False),
        sa.Column('council_id', sa.String(), nullable=False),
        sa.Column('state', sa.String(), nullable=False),
        sa.Column('title', sa.Text(), nullable=True),
        sa.Column('date', sa.DateTime(), nullable=True),
        sa.Column('reason', sa.String(), nullable=False),
        sa.Column('first_seen_at', sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.Column('last_seen_at', sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.Column('seen_count', sa.Integer(), server_default='1', nullable=False),
    )
    op.create_index('ix_uncarried_items_url', 'uncarried_items', ['url'], unique=True)
    op.create_index('ix_uncarried_items_council_id', 'uncarried_items', ['council_id'])
    op.create_index('ix_uncarried_items_reason', 'uncarried_items', ['reason'])


def downgrade() -> None:
    op.drop_index('ix_uncarried_items_reason', table_name='uncarried_items')
    op.drop_index('ix_uncarried_items_council_id', table_name='uncarried_items')
    op.drop_index('ix_uncarried_items_url', table_name='uncarried_items')
    op.drop_table('uncarried_items')
    op.drop_column('articles', 'status_reason')
