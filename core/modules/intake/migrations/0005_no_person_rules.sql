-- Intake learns channels and chats, never a person: a learned rule on a sender, and the decisions and proposals that led to one, go. Owner rules on a sender stay.
delete from rules where origin = 'learned' and match ? 'author';
delete from decisions where split_part(key, '|', 2) = 'author';
delete from proposals where split_part(key, '|', 2) = 'author';
